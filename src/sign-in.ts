import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { z } from "zod"

import { canAsk, confirm, hidden, type Question, typed } from "./ask"
import { codexCopy, codexLife, codexLogin, loginFile, type Refused } from "./codex-login"
import { DEFAULT_TTL_SECONDS } from "./jobs"
import { claudeOnPath, type Item, missing, ok } from "./readiness"
import { leadDir, worktrees } from "./repo"
import {
  hasSecret,
  readSecret,
  SECRET_NAME,
  StoreRefused,
  secretValue,
  writeSecret,
} from "./secrets"
import { fail, runTerminal } from "./step"
import { userFolder } from "./user-folder"
import type { Credential } from "./vm"

export const HOSTS = ["claude", "codex", "agy"] as const
export type Host = (typeof HOSTS)[number]
export const LOGINS = ["claude", "codex"] as const
type Login = (typeof LOGINS)[number]

export const SIGN_IN = "the VMs' sign-in"
const SIGN_IN_FILE = "sign-in.json"
const SETUP = "pstack setup"
const NO_PROFILE = `${SETUP} in a terminal, ${SETUP} --hub forward, ${SETUP} --hub-url <url> --tag <tag>, or ${SETUP} --logins claude`
const MODELS = "/v1/models"
const HERE = "http://127.0.0.1"
const DEFAULT_PORT = 8317
export const HUB_TIMEOUT_MS = 5_000
const TAG = /^tag:[A-Za-z][A-Za-z0-9-]*$/u
const DEFAULT_TAG = "tag:pstack"
const TAG_NOTE =
  "The tag must be listed under tagOwners in your tailnet's policy file, and the key made for it: reusable and ephemeral."
export const SIGN_IN_QUESTION = "How do Claude Code, Codex and agy sign in on the VMs?"
export const TRANSPORTS = ["forward", "tailscale"] as const
export const SIGN_IN_ANSWERS = [
  "a login hub (CLIProxyAPI) on this machine, through boat's forward: your sign-ins stay here, each VM gets only a key to the hub, and this machine stays on while a job runs",
  "a login hub (CLIProxyAPI) on this machine or another of yours, over Tailscale: your sign-ins stay there, and each VM gets only a key to the hub",
  "copies of your sign-ins: a Claude token from `claude setup-token` and your Codex login without its refresh token; each sits on a VM only while its job runs",
]
export const HUB_PLACE_QUESTION = "Where does the hub run?"
export const HUB_PLACES = ["on this machine", "on another machine"]
const TOKEN = { secret: "claude-token", file: "token" } as const
const MAKE_TOKEN = `claude setup-token in a terminal, then pstack secret set ${TOKEN.secret}`

const signInFile = z.strictObject({ profile: z.string().regex(SECRET_NAME) })

const parsedUrl = (given: string): URL | undefined =>
  URL.canParse(given) ? new URL(given) : undefined

const hubUrl = z
  .string()
  .refine(
    (given) => ["http:", "https:"].includes(parsedUrl(given)?.protocol ?? ""),
    "an http or https URL",
  )
  .refine((given) => {
    const url = parsedUrl(given)
    return url === undefined || (url.username === "" && url.password === "")
  }, "a hub's URL holds no user or password")
  .transform((given) => given.replace(/\/+$/u, ""))

const tag = z.string().regex(TAG, "tag:<name>, the name a letter, then letters, digits or dashes")

export const hubPort = z.number().int().min(1).max(65_535)

const hubSchema = z.discriminatedUnion("transport", [
  z.strictObject({ transport: z.literal("forward"), port: hubPort }),
  z.strictObject({ transport: z.literal("tailscale"), url: hubUrl, tag }),
])

const loginsSchema = z
  .array(z.enum(LOGINS))
  .refine((logins) => logins.includes("claude"), "claude, every card's review's host")

const copiesSchema = z.strictObject({
  logins: loginsSchema,
  codexApiKey: z.literal(true).optional(),
})

const profileSchema = z.union([z.strictObject({ hub: hubSchema }), copiesSchema])

export type Hub = z.infer<typeof hubSchema>
export type Profile = z.infer<typeof profileSchema>
type Copies = z.infer<typeof copiesSchema>

export interface HubGiven {
  readonly transport: Hub["transport"]
  readonly url: string | undefined
  readonly tag: string | undefined
  readonly port: number | undefined
}

type HubDefaults = Partial<Omit<HubGiven, "transport">>

export interface Held {
  readonly url: string | undefined
  readonly tag: string | undefined
}

export interface Settled {
  readonly profile: Profile
  readonly gaps: readonly Item[]
}

const listed = z.looseObject({ data: z.array(z.looseObject({ id: z.string() })) })

interface Join {
  readonly body: string
  readonly args: readonly string[]
  readonly input: string
}

export interface Placing {
  readonly credentials: readonly Credential[]
  readonly tools: Readonly<Record<string, string>>
  readonly join?: (name: string) => Join
}

interface Asked {
  readonly name: string
  readonly text: string
  readonly note?: string
}

interface Mode {
  readonly said: string
  readonly url: string
  readonly secrets: readonly string[]
  readonly asks: readonly Asked[]
  readonly tools: readonly string[]
  readonly forward: number | undefined
  readonly join: (held: Readonly<Record<string, string>>, name: string) => Join
}

export interface Answer {
  readonly status: number | null
  readonly ms: number
}

export interface SignIn {
  readonly item: Item
  readonly url: string | undefined
  readonly answer: Answer | undefined
  readonly values: readonly string[]
  readonly placing: Placing | undefined
  readonly forward: number | undefined
  readonly tools: Readonly<Record<string, string>>
}

interface Wanted {
  readonly said: string
  readonly fits: (id: string) => boolean
}

const TAILSCALE_UP = `set -e
umask 077
k=$(mktemp)
trap 'rm -f "$k"' EXIT
cat > "$k"
sudo -n tailscale up --auth-key="file:$k" --advertise-tags="$1" --hostname="$2" --ssh=false --timeout=90s --reset`

const PROBE = `code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -K -)
test "$code" = 200 || { echo "the hub at $1 answered $code on this VM through boat's forward" >&2; exit 1; }`

const curlConfig = (url: string, key: string): string =>
  `url = ${JSON.stringify(`${url}${MODELS}`)}\nheader = ${JSON.stringify(`Authorization: Bearer ${key}`)}\n`

const settings = (env: Readonly<Record<string, string>>): string =>
  JSON.stringify({ env, promptCacheTtl: "1h" })

const codexConfig = (url: string, key: string): string => `model_provider = "hub"

[model_providers.hub]
name = "hub"
base_url = ${JSON.stringify(`${url}/v1`)}
wire_api = "responses"
experimental_bearer_token = ${JSON.stringify(key)}
`

const HOST_FILES: Readonly<Record<Host, (url: string, key: string) => Credential>> = {
  claude: (url, key) => ({
    host: "claude",
    file: "settings.json",
    value: settings({ ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: key }),
  }),
  codex: (url, key) => ({ host: "codex", file: "config.toml", value: codexConfig(url, key) }),
  agy: (url, key) => ({
    host: "agy",
    file: "settings.json",
    value: settings({ AGY_LLM_GATEWAY_URL: url, AGY_LLM_GATEWAY_API_KEY: key }),
  }),
}

const keyAsked = (url: string): Asked => ({
  name: "hub-key",
  text: `The key the hub at ${url} accepts (input hidden)`,
})

function modeOf(hub: Hub): Mode {
  if (hub.transport === "forward") {
    const url = `${HERE}:${hub.port}`
    return {
      said: "the hub through boat's forward",
      url,
      secrets: ["hub-key"],
      asks: [keyAsked(url)],
      tools: ["curl"],
      forward: hub.port,
      join: (held) => ({ body: PROBE, args: [url], input: curlConfig(url, held["hub-key"] ?? "") }),
    }
  }
  return {
    said: "the hub over Tailscale",
    url: hub.url,
    secrets: ["hub-key", "tailscale-auth-key"],
    asks: [
      {
        name: "tailscale-auth-key",
        text: `A reusable auth key for ${hub.tag}, from your tailnet's keys page (input hidden)`,
        note: TAG_NOTE,
      },
      keyAsked(hub.url),
    ],
    tools: ["tailscale"],
    forward: undefined,
    join: (held, name) => ({
      body: TAILSCALE_UP,
      args: [hub.tag, name.slice(0, 63)],
      input: held["tailscale-auth-key"] ?? "",
    }),
  }
}

export async function cloneProfile(root: string): Promise<string> {
  const folder = await leadDir(root)
  const file = join(folder, SIGN_IN_FILE)
  if (existsSync(file)) {
    try {
      return signInFile.parse(JSON.parse(readFileSync(file, "utf8"))).profile
    } catch {
      fail(`${file} is no { "profile": "<name>" }, the name ${SECRET_NAME.source}`)
    }
  }
  const [main] = await worktrees(root)
  const slug = basename(main?.path ?? root)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .slice(0, 55)
    .replace(/-+$/u, "")
  const common = createHash("sha256").update(dirname(folder)).digest("hex").slice(0, 6)
  return `${slug || "clone"}-${common}`
}

const profileFile = (profile: string): string => join(userFolder(), "profiles", `${profile}.json`)

export function readProfile(profile: string): Profile | undefined {
  const file = profileFile(profile)
  if (!existsSync(file)) return undefined
  try {
    return profileSchema.safeParse(JSON.parse(readFileSync(file, "utf8"))).data
  } catch {
    return undefined
  }
}

export function signInSummary(name: string, profile: Profile): string {
  if (!("hub" in profile)) return `login copies for ${profile.logins.join(", ")}, profile ${name}`
  const mode = modeOf(profile.hub)
  return `${mode.said}, ${mode.url}, profile ${name}`
}

export async function codexItem(root: string): Promise<Item | undefined> {
  const profile = readProfile(await cloneProfile(root))
  if (profile === undefined || "hub" in profile || !profile.logins.includes("codex"))
    return undefined
  return codexLife(profile.codexApiKey === true)
}

const modeTools = (mode: Mode | undefined): Readonly<Record<string, string>> =>
  Object.fromEntries(mode?.tools.map((tool) => [tool, mode.said]) ?? [])

export const toolsOf = (profile: Profile): Readonly<Record<string, string>> =>
  "hub" in profile ? modeTools(modeOf(profile.hub)) : {}

export function loginsOf(given: string): readonly Login[] {
  const read = loginsSchema.safeParse(given.split(","))
  if (!read.success) {
    fail(`--logins names claude, every card's review's host, of ${LOGINS.join(", ")}: not ${given}`)
  }
  return read.data
}

async function nameProfile(root: string, profile: string): Promise<void> {
  const folder = await leadDir(root)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, SIGN_IN_FILE), `${JSON.stringify({ profile })}\n`)
}

export async function setUpHub(given: HubGiven, current: HubDefaults | undefined): Promise<Hub> {
  const read = hubSchema.safeParse(
    given.transport === "forward"
      ? { transport: "forward", port: given.port ?? current?.port ?? DEFAULT_PORT }
      : await overTailscale(given, current),
  )
  if (!read.success) {
    fail(
      `the hub: ${read.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    )
  }
  return read.data
}

async function overTailscale(given: HubGiven, current: HubDefaults | undefined) {
  const asking = canAsk()
  const address = { text: "The hub's address", answeredBy: "--hub-url <url>" }
  const url =
    given.url ??
    (asking
      ? await typed(address, hubUrl, current?.url)
      : (current?.url ?? fail("a hub set up with no terminal needs --hub-url <url>")))
  const joined = { text: "The tag the VMs join your tailnet with", answeredBy: "--tag <tag>" }
  const fallback = current?.tag ?? DEFAULT_TAG
  const named = given.tag ?? (asking ? await typed(joined, tag, fallback) : fallback)
  return { transport: "tailscale", url, tag: named }
}

export async function writeProfile(root: string, name: string, profile: Profile): Promise<void> {
  const file = profileFile(name)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`)
  await nameProfile(root, name)
}

async function askToken(profile: string, again: boolean): Promise<Item | undefined> {
  if (!again && (await hasSecret(profile, TOKEN.secret))) return undefined
  const claude = claudeOnPath()
  if (!claude.ok) return claude
  if (!canAsk()) return undefined
  const make = {
    text: "Make a Claude token now (claude setup-token, which opens your browser)?",
    answeredBy: MAKE_TOKEN,
  }
  if (await confirm(make, true)) {
    const code = runTerminal("claude setup-token", ["claude", "setup-token"], {
      cwd: process.cwd(),
    })
    if (code !== 0) {
      return missing(
        SIGN_IN,
        `claude setup-token, exit ${code}`,
        `claude setup-token in a terminal, then ${SETUP}`,
      )
    }
  }
  const paste = {
    text: "Paste the token claude setup-token printed (input hidden)",
    answeredBy: `pstack secret set ${TOKEN.secret}`,
  }
  await writeSecret(profile, TOKEN.secret, await hidden(paste, secretValue), { replace: again })
  return undefined
}

const withCodex = (logins: readonly Login[]): Login[] =>
  LOGINS.filter((login) => login === "codex" || logins.includes(login))

async function askCodex(copies: Copies, offer: boolean): Promise<Copies> {
  const named = copies.logins.includes("codex")
  if (!named && !offer) return copies
  const login = codexLogin()
  if (!("kind" in login)) return copies
  if (login.kind === "api key") {
    const consent =
      copies.codexApiKey === true ||
      (canAsk() &&
        (await confirm(
          {
            text: "Your Codex login is an API key, which works until you revoke it. Copy it to each codex job's VM?",
            answeredBy: `${SETUP} --logins claude,codex in a terminal`,
          },
          false,
        )))
    return consent ? { logins: withCodex(copies.logins), codexApiKey: true } : copies
  }
  if (!named) {
    const copy = {
      text: `Copy your Codex login (${loginFile()}) to codex jobs, without its refresh token?`,
      answeredBy: `${SETUP} --logins claude,codex`,
    }
    if (!(await confirm(copy, true))) return copies
  }
  await codexCopy(DEFAULT_TTL_SECONDS, false)
  return { ...copies, logins: withCodex(copies.logins) }
}

export const heldOf = (hub: Hub | undefined): Held => ({
  url: hub === undefined ? undefined : modeOf(hub).url,
  tag: hub?.transport === "tailscale" ? hub.tag : undefined,
})

const heldElsewhere = (hub: Hub, held: Held): readonly string[] => [
  ...(held.url !== undefined && held.url !== modeOf(hub).url ? ["hub-key"] : []),
  ...(hub.transport === "tailscale" && held.tag !== undefined && held.tag !== hub.tag
    ? ["tailscale-auth-key"]
    : []),
]

export async function askSecrets(
  name: string,
  profile: Profile,
  given: { readonly again: boolean; readonly offer: boolean; readonly held: Held },
): Promise<Settled> {
  if (!("hub" in profile)) {
    const token = await askToken(name, given.again)
    if (token !== undefined) return { profile, gaps: [token] }
    return { profile: await askCodex(profile, given.offer), gaps: [] }
  }
  if (!canAsk()) return { profile, gaps: [] }
  const elsewhere = heldElsewhere(profile.hub, given.held)
  for (const asked of modeOf(profile.hub).asks) {
    const again = elsewhere.includes(asked.name)
    if (!again && (await hasSecret(name, asked.name))) continue
    if (asked.note !== undefined) console.log(asked.note)
    const question = { text: asked.text, answeredBy: `pstack secret set ${asked.name}` }
    await writeSecret(name, asked.name, await hidden(question, secretValue), { replace: again })
  }
  return { profile, gaps: [] }
}

export function hostsOf(given: string): readonly Host[] {
  const named = given.split(",")
  const hosts = HOSTS.filter((host) => named.includes(host))
  if (hosts.length !== named.length || hosts.length === 0) {
    fail(`--sign-in names hosts of ${HOSTS.join(", ")}, comma-separated, not ${given}`)
  }
  return hosts
}

function wantedOf(hosts: readonly Host[], builder: string | undefined): readonly Wanted[] {
  const [host, model] = builder?.split("/") ?? []
  return hosts.flatMap((each): readonly Wanted[] => {
    if (each === "claude") {
      return [{ said: "claude- model for claude", fits: (id) => id.startsWith("claude-") }]
    }
    return each === host && model !== undefined
      ? [{ said: `${model} for ${builder}`, fits: (id) => id === model }]
      : [{ said: `model for ${each}`, fits: () => true }]
  })
}

const gap = (
  detail: string,
  next: string,
  mode?: Mode,
  answer?: Answer,
  values: readonly string[] = [],
): SignIn => ({
  item: missing(SIGN_IN, detail, next),
  url: mode?.url,
  answer,
  values,
  placing: undefined,
  forward: mode?.forward,
  tools: modeTools(mode),
})

async function heldSecrets(
  profile: string,
  names: readonly string[],
  unset: (name: string) => string,
): Promise<{ readonly held: Readonly<Record<string, string>> } | Refused> {
  try {
    for (const name of names) {
      if (!(await hasSecret(profile, name))) {
        return { detail: `profile ${profile} holds no ${name}`, next: unset(name) }
      }
    }
    const held: Record<string, string> = {}
    for (const name of names) held[name] = await readSecret(profile, name)
    return { held }
  } catch (error) {
    if (!(error instanceof StoreRefused)) throw error
    return { detail: error.detail, next: error.next }
  }
}

const placed = (copies: Copies, hosts: readonly Host[], login: Login): boolean =>
  copies.logins.includes(login) && hosts.includes(login)

async function copiesOf(
  profile: string,
  copies: Copies,
  hosts: readonly Host[],
  ttl: number,
): Promise<SignIn> {
  const claude = placed(copies, hosts, "claude")
  const stored = await heldSecrets(
    profile,
    claude ? [TOKEN.secret] : [],
    () => `${SETUP} in a terminal, or ${MAKE_TOKEN}`,
  )
  if ("detail" in stored) return gap(stored.detail, stored.next)
  const codex = placed(copies, hosts, "codex")
    ? await codexCopy(ttl, copies.codexApiKey === true)
    : undefined
  if (codex !== undefined && "detail" in codex) return gap(codex.detail, codex.next)
  const token = stored.held[TOKEN.secret]
  const credentials = [
    ...(token === undefined ? [] : [{ host: "claude" as const, file: TOKEN.file, value: token }]),
    ...(codex === undefined ? [] : [codex.credential]),
  ]
  return {
    item: ok(SIGN_IN, signInSummary(profile, copies)),
    url: undefined,
    answer: undefined,
    values: [...(token === undefined ? [] : [token]), ...(codex?.values ?? [])],
    placing: { credentials, tools: {} },
    forward: undefined,
    tools: {},
  }
}

export async function askHub(
  url: string,
  key: string,
): Promise<Answer & { readonly ids: readonly string[] | undefined }> {
  const started = performance.now()
  const got = await fetch(`${url}${MODELS}`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    redirect: "manual",
  })
    .then(async (response) => {
      const text = await response.text()
      const ids = (() => {
        try {
          return listed.safeParse(JSON.parse(text)).data?.data.map((model) => model.id)
        } catch {
          return undefined
        }
      })()
      return { status: response.status, ids }
    })
    .catch(() => ({ status: null, ids: undefined }))
  return { ...got, ms: Math.round(performance.now() - started) }
}

export async function signInOf(
  root: string,
  hosts: readonly Host[],
  builder?: string,
  ttl = DEFAULT_TTL_SECONDS,
): Promise<SignIn> {
  const profile = await cloneProfile(root)
  const file = profileFile(profile)
  if (!existsSync(file)) return gap(`no profile ${profile}: ${file} is not there`, NO_PROFILE)
  const read = (() => {
    try {
      return profileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")))
    } catch {
      return undefined
    }
  })()
  if (!read?.success) {
    const issues = read?.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    return gap(`${file} is no profile: ${issues?.join("; ") ?? "no JSON"}`, SETUP)
  }
  if (!("hub" in read.data)) return copiesOf(profile, read.data, hosts, ttl)
  const { hub } = read.data
  const mode = modeOf(hub)
  const { url } = mode
  const stored = await heldSecrets(profile, mode.secrets, (name) => `pstack secret set ${name}`)
  if ("detail" in stored) return gap(stored.detail, stored.next, mode)
  const { held } = stored
  const key = held["hub-key"] ?? ""
  const values = Object.values(held)
  const asked = await askHub(url, key)
  const answer = { status: asked.status, ms: asked.ms }
  const refused = (detail: string, next: string): SignIn => gap(detail, next, mode, answer, values)
  const reachable = `start the hub at ${url}, or name another with ${SETUP}`
  if (asked.status === null) {
    return refused(`no answer from ${url} within ${HUB_TIMEOUT_MS / 1000} s`, reachable)
  }
  if (asked.status === 401) {
    return refused(
      `${url} refused profile ${profile}'s hub-key (401)`,
      "pstack secret set hub-key --replace",
    )
  }
  if (asked.status !== 200 || asked.ids === undefined) {
    const what = asked.status === 200 ? "200 with no model list" : String(asked.status)
    return refused(`${url}${MODELS} answered ${what}`, reachable)
  }
  const ids = asked.ids
  const lacking = wantedOf(hosts, builder).filter((wanted) => !ids.some(wanted.fits))
  if (lacking.length > 0) {
    return refused(
      `${url} lists no ${lacking.map((wanted) => wanted.said).join(" and no ")}`,
      `sign ${hosts.join(", ")} in on the hub at ${url}`,
    )
  }
  return {
    item: ok(SIGN_IN, signInSummary(profile, read.data)),
    url,
    answer,
    values,
    placing: {
      credentials: hosts.map((host) => HOST_FILES[host](url, key)),
      tools: toolsOf(read.data),
      join: (name) => mode.join(held, name),
    },
    forward: mode.forward,
    tools: modeTools(mode),
  }
}
