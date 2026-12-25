import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Document, isMap, isSeq, parseDocument } from "yaml"
import { z } from "zod"

import { canAsk, confirm } from "./ask"
import { type Item, missing } from "./readiness"
import { closed, hasSecret, readSecret, writeClosed, writeSecret } from "./secrets"
import { askHub, type Hub } from "./sign-in"
import { fail, gitNow, run, runNow, runTerminal } from "./step"
import { serve, serveArgs, serves, TAILSCALE_APP, tailnet, tailscaleCli } from "./tailscale"
import { quote } from "./vm"

const CLI = "cliproxyapi"
const PORT = 8317
const LOCAL = "127.0.0.1"
const HUB_KEY = "hub-key"
const WAIT_MS = 30_000
const HELP_MS = 10_000
const SHIPPED = "cliproxyapi.conf.default"
// why: CLIProxyAPI's config-version 8 keeps the port and host under server and the client keys under access.
const SECTIONED_FROM = 8
const CONFIG_DEFAULT = /-config\b[^\n]*(?:\n(?![ \t]*-)[^\n]*)*?\(default ("?)([^"\n]+)\1\)$/mu
const PLAIN = /^[\w@%+=:,./-]+$/u
const CONFIG = "the hub's config"
const HUB = "the hub"
const KEY = "the hub's key"
const CLAUDE = "the hub's Claude sign-in"

export interface LocalGiven {
  readonly transport: Hub["transport"]
  readonly yes: boolean
  readonly port: number | undefined
  readonly config: string | undefined
}

export interface LocalHub {
  readonly port: number
  readonly url: string | undefined
}

interface Offer {
  readonly item: string
  readonly detail: string
  readonly question: string
  readonly action: string
}

interface Service {
  readonly tool: string
  readonly question: string
  readonly start: readonly string[]
  readonly restart: readonly string[]
  readonly prepare: (binary: string, config: string) => void
  readonly ours: (binary: string, config: string) => boolean
}

interface Settings {
  readonly port: number | undefined
  readonly keys: readonly string[] | null | undefined
}

interface Layout {
  readonly host: readonly string[]
  readonly port: readonly string[]
  readonly keys: readonly string[]
  readonly settings: z.ZodType<Settings>
}

interface Parsed {
  readonly doc: Document
  readonly layout: Layout
  readonly port: number
  readonly keys: readonly string[]
}

interface Login {
  readonly item: string
  readonly flag: string
  readonly fits: (id: string) => boolean
  readonly text: (command: string) => string
}

class Gap extends Error {
  constructor(readonly item: Item) {
    super(item.detail)
  }
}

const portSetting = z.int().min(1).max(65535).optional()
const keysSetting = z.array(z.string()).nullish()

const TOP: Layout = {
  host: ["host"],
  port: ["port"],
  keys: ["api-keys"],
  settings: z
    .looseObject({ port: portSetting, "api-keys": keysSetting })
    .transform((config) => ({ port: config.port, keys: config["api-keys"] })),
}

const SECTIONED: Layout = {
  host: ["server", "host"],
  port: ["server", "port"],
  keys: ["access", "api-keys"],
  settings: z
    .looseObject({
      server: z.looseObject({ port: portSetting }).optional(),
      access: z.looseObject({ "api-keys": keysSetting }).optional(),
    })
    .transform((config) => ({ port: config.server?.port, keys: config.access?.["api-keys"] })),
}

function layoutOf(doc: Document): Layout {
  const version = doc.get("config-version")
  const sectioned = typeof version === "number" && version >= SECTIONED_FROM
  return sectioned || doc.has("access") ? SECTIONED : TOP
}

const isClaude = (id: string): boolean => id.startsWith("claude-")

const LOGINS: readonly Login[] = [
  {
    item: "the hub's Codex sign-in",
    flag: "-codex-login",
    fits: (id) => id.startsWith("gpt-"),
    text: (command) =>
      `The hub has no Codex sign-in, which codex builders need. Sign it in now (${command})?`,
  },
  {
    item: "the hub's agy sign-in",
    flag: "-antigravity-login",
    fits: (id) => id.startsWith("gemini-"),
    text: (command) =>
      `The hub has no agy models, which agy builders need. Sign it in now (${command})?`,
  },
]

const here = { cwd: process.cwd() }

function gap(item: string, detail: string, next: string): never {
  throw new Gap(missing(item, detail, next))
}

const shown = (args: readonly string[]): string =>
  args.map((arg) => (PLAIN.test(arg) ? arg : quote(arg))).join(" ")

const retry = (given: LocalGiven): string =>
  shown([
    "pstack",
    "setup",
    "--hub",
    given.transport,
    ...(given.port === undefined ? [] : ["--port", String(given.port)]),
    ...(given.config === undefined ? [] : ["--hub-config", given.config]),
    ...(given.yes ? ["--yes"] : []),
  ])

const then = (step: string, given: LocalGiven): string => `${step}, then ${retry(given)}`

function needed(tool: string, item: string, detail: string, next: string): void {
  if (Bun.which(tool) === null) gap(item, `${detail}, and no ${tool} on PATH`, next)
}

async function offered(offer: Offer, given: LocalGiven): Promise<void> {
  if (given.yes) return
  if (canAsk() && (await confirm({ text: offer.question, answeredBy: "--yes" }, true))) return
  gap(offer.item, offer.detail, `${offer.action}, or ${retry({ ...given, yes: true })}`)
}

async function within(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  const until = Date.now() + ms
  for (;;) {
    if (await check()) return true
    if (Date.now() >= until) return false
    await Bun.sleep(250)
  }
}

const unitFile = (): string =>
  join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "systemd",
    "user",
    `${CLI}.service`,
  )

const unitArg = (arg: string): string => JSON.stringify(arg).replaceAll("%", "%%")

const unitText = (binary: string, config: string): string => `[Unit]
Description=CLIProxyAPI, the login hub pstack set up

[Service]
ExecStart=${unitArg(binary)} -config ${unitArg(config)}
Restart=on-failure

[Install]
WantedBy=default.target
`

function writeUnit(binary: string, config: string): void {
  const file = unitFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, unitText(binary, config))
}

const unitWritten = (binary: string, config: string): boolean =>
  existsSync(unitFile()) && readFileSync(unitFile(), "utf8") === unitText(binary, config)

const BREW: Service = {
  tool: "brew",
  question: `Start the hub now (brew services start ${CLI})?`,
  start: ["brew", "services", "start", CLI],
  restart: ["brew", "services", "restart", CLI],
  prepare: () => {},
  ours: () => false,
}

const SYSTEMD: Service = {
  tool: "systemctl",
  question: `Start the hub now as your user service (systemctl --user enable --now ${CLI})?`,
  start: ["systemctl", "--user", "enable", "--now", CLI],
  restart: ["systemctl", "--user", "restart", CLI],
  prepare: writeUnit,
  ours: unitWritten,
}

async function onMac(): Promise<boolean> {
  const ran = await run("uname -s", ["uname", "-s"], { ...here, quiet: true, timeoutMs: HELP_MS })
  return ran.stdout.trim() === "Darwin"
}

async function installed(mac: boolean, given: LocalGiven): Promise<string> {
  const found = Bun.which(CLI)
  if (found !== null) return found
  const detail = `no ${CLI} on PATH`
  const release = then("install it from the CLIProxyAPI releases page", given)
  if (!mac) gap(CLI, detail, release)
  needed("brew", CLI, detail, `install Homebrew (https://brew.sh), or ${release}`)
  const install = shown(["brew", "install", CLI])
  await offered(
    {
      item: CLI,
      detail,
      question: `CLIProxyAPI is not installed. Install it now (${install})?`,
      action: install,
    },
    given,
  )
  const code = runNow(install, ["brew", "install", CLI], here)
  return (
    Bun.which(CLI) ??
    gap(CLI, `${install} exited ${code}, and left no ${CLI} on PATH`, then(install, given))
  )
}

const existing = (folder: string): string =>
  existsSync(folder) ? folder : existing(dirname(folder))

function checked(path: string): string {
  const folder = existing(dirname(path))
  const top = gitNow(folder, ["rev-parse", "--show-toplevel"])
  if (top.ok && !gitNow(folder, ["check-ignore", "-q", path]).ok) {
    fail(
      `${path} is inside the git worktree ${top.out}, which does not ignore it, so a commit could take every hub key: name a config outside it with --hub-config <path>`,
    )
  }
  closed(path, "600")
  return path
}

async function defaultConfig(binary: string, given: LocalGiven): Promise<string> {
  const help = await run(`${CLI} -h`, [binary, "-h"], { ...here, quiet: true, timeoutMs: HELP_MS })
  const named =
    CONFIG_DEFAULT.exec(`${help.stderr}\n${help.stdout}`)?.[2] ??
    gap(CONFIG, `${CLI} -h names no default for -config`, retry({ ...given, config: "<path>" }))
  // why: the hub reads a relative -config from its working folder, a user unit's home folder.
  return resolve(homedir(), named)
}

function readConfig(path: string, given: LocalGiven): Parsed {
  const doc = parseDocument(readFileSync(path, "utf8"))
  const [error] = doc.errors
  if (error !== undefined) {
    const [at] = error.linePos ?? []
    // why: yaml's message quotes the lines around the fault, which may hold a key.
    fail(`${path} is no YAML: ${error.code} at line ${at?.line}, column ${at?.col}`)
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    const write = "write the hub's settings in it as key: value lines"
    gap(CONFIG, `${path} is no YAML mapping`, then(write, given))
  }
  const layout = layoutOf(doc)
  const read = layout.settings.safeParse(doc.toJS() ?? {})
  if (!read.success) {
    fail(
      `${path}: ${read.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    )
  }
  return { doc, layout, port: read.data.port ?? PORT, keys: read.data.keys ?? [] }
}

function firstConfig(path: string, port: number, given: LocalGiven): string {
  const shipped = join(dirname(path), SHIPPED)
  const { doc, layout } = existsSync(shipped)
    ? readConfig(shipped, given)
    : { doc: new Document({ "config-version": SECTIONED_FROM }), layout: SECTIONED }
  doc.setIn(layout.host, LOCAL)
  doc.setIn(layout.port, port)
  if (doc.hasIn(layout.keys)) doc.setIn(layout.keys, doc.createNode([]))
  return doc.toString({ lineWidth: 0 })
}

async function configured(path: string, given: LocalGiven): Promise<Parsed> {
  if (!existsSync(path)) {
    const port = given.port ?? PORT
    await offered(
      {
        item: CONFIG,
        detail: `no config at ${path}`,
        question: `Write a config for the hub at ${path}: it listens on ${LOCAL}:${port} only and only you can read it?`,
        action: `write it, listening on ${LOCAL}:${port} only, mode 600`,
      },
      given,
    )
    writeClosed(path, firstConfig(path, port, given))
  }
  const read = readConfig(path, given)
  if (given.port !== undefined && given.port !== read.port) {
    fail(
      `${path} sets port ${read.port}, not --port ${given.port}: drop --port, or change its port`,
    )
  }
  return read
}

const answers = async (url: string): Promise<boolean> => (await askHub(url, "")).status !== null

async function running(
  url: string,
  binary: string,
  config: string,
  service: Service,
  given: LocalGiven,
): Promise<void> {
  if (await answers(url)) return
  const start = shown(service.start)
  const yourself = then(`start it yourself with ${shown([CLI, "-config", config])}`, given)
  needed(service.tool, HUB, `nothing answers at ${url}`, yourself)
  await offered(
    { item: HUB, detail: `nothing answers at ${url}`, question: service.question, action: start },
    given,
  )
  service.prepare(binary, config)
  const code = runNow(start, service.start, here)
  if (code !== 0 || !(await within(WAIT_MS, () => answers(url)))) {
    gap(
      HUB,
      `${url} did not answer within ${WAIT_MS / 1000} s of ${start} (exit ${code})`,
      then(`${shown([CLI, "-config", config])}, which prints why it does not start`, given),
    )
  }
}

async function keyed(
  profile: string,
  url: string,
  binary: string,
  config: string,
  read: Parsed,
  service: Service,
  given: LocalGiven,
): Promise<string> {
  const stored = (await hasSecret(profile, HUB_KEY))
    ? await readSecret(profile, HUB_KEY)
    : undefined
  const where = read.layout.keys.join(".")
  if (stored === undefined || !read.keys.includes(stored)) {
    await offered(
      {
        item: KEY,
        detail:
          stored === undefined
            ? `profile ${profile} holds no ${HUB_KEY}`
            : `${config}'s ${where} lack profile ${profile}'s ${HUB_KEY}`,
        question: `Add a key for the VMs to ${config} (${where})?`,
        action: `add profile ${profile}'s ${HUB_KEY} to ${config}'s ${where}`,
      },
      given,
    )
  }
  const key = stored ?? randomBytes(32).toString("hex")
  if (stored === undefined) await writeSecret(profile, HUB_KEY, key, { replace: false })
  const edited = !read.keys.includes(key)
  if (edited) {
    const keys = read.doc.getIn(read.layout.keys)
    if (isSeq(keys)) keys.add(read.doc.createNode(key))
    else read.doc.setIn(read.layout.keys, read.doc.createNode([key]))
    writeClosed(config, read.doc.toString({ lineWidth: 0 }))
  }
  const takes = async () => (await askHub(url, key)).status === 200
  // why: only a config just edited can still be loading; a key it already held needs a restart.
  if (await (edited ? within(WAIT_MS, takes) : takes())) return key
  const restart = shown(service.restart)
  const refused = `${url} refused profile ${profile}'s ${HUB_KEY}`
  const yourself = then("restart the hub yourself", given)
  needed(service.tool, KEY, refused, yourself)
  const question = `The hub refuses the key in ${config}. Restart it now (${restart})?`
  if (service.ours(binary, config)) {
    await offered({ item: KEY, detail: refused, question, action: restart }, given)
  } else if (!(canAsk() && (await confirm({ text: question, answeredBy: restart }, false)))) {
    gap(KEY, refused, yourself)
  }
  const code = runNow(restart, service.restart, here)
  if (code !== 0) gap(KEY, `${refused}, and ${restart} exited ${code}`, yourself)
  if (await within(WAIT_MS, takes)) return key
  return gap(KEY, `${refused}, after ${restart} too`, then(`check ${config}'s ${where}`, given))
}

const listed = async (url: string, key: string): Promise<readonly string[]> =>
  (await askHub(url, key)).ids ?? []

async function signedIn(
  url: string,
  key: string,
  binary: string,
  config: string,
  given: LocalGiven,
): Promise<void> {
  const ids = await listed(url, key)
  const login = (flag: string): string => shown([CLI, flag, "-config", config])
  const signIn = (item: string, flag: string): void => {
    const code = runTerminal(login(flag), [binary, flag, "-config", config], here)
    if (code !== 0) gap(item, `${login(flag)} exited ${code}`, then(login(flag), given))
  }
  if (!ids.some(isClaude)) {
    const claude = login("-claude-login")
    const detail = `${url} lists no claude- model, which every card's review needs`
    const next = then(claude, given)
    const text = `The hub has no Claude sign-in, which every card's review needs. Sign it in now (${claude})?`
    if (!(canAsk() && (await confirm({ text, answeredBy: claude }, true)))) {
      gap(CLAUDE, detail, next)
    }
    signIn(CLAUDE, "-claude-login")
    const now = async () => (await listed(url, key)).some(isClaude)
    if (!(await within(WAIT_MS, now))) gap(CLAUDE, detail, next)
  }
  if (!canAsk()) return
  for (const each of LOGINS) {
    if (ids.some(each.fits)) continue
    const text = each.text(login(each.flag))
    if (await confirm({ text, answeredBy: login(each.flag) }, false)) signIn(each.item, each.flag)
  }
}

async function onTailnet(port: number, given: LocalGiven): Promise<string> {
  const cli =
    tailscaleCli() ??
    gap(
      "tailscale",
      `no tailscale on PATH or at ${TAILSCALE_APP}`,
      then("install Tailscale and sign in", given),
    )
  const self = await tailnet(cli)
  if (self.state !== "Running" || self.name === undefined) {
    gap("tailscale sign-in", `tailscale is ${self.state}`, then(shown([cli, "up"]), given))
  }
  const target = `http://${LOCAL}:${port}`
  if (!(await serves(cli, port, target))) {
    const command = shown([cli, ...serveArgs(port, target)])
    await offered(
      {
        item: "the hub on your tailnet",
        detail: `tailscale serves no https port ${port} from ${target}`,
        question: `Serve the hub on your tailnet (${command})?`,
        action: command,
      },
      given,
    )
    const ran = await serve(cli, port, target)
    if (ran.code !== 0) {
      gap(
        "tailnet HTTPS",
        `${command} exited ${ran.code}`,
        then("turn on HTTPS certificates in your tailnet's DNS settings", given),
      )
    }
  }
  return `https://${self.name}:${port}`
}

async function walk(profile: string, asked: LocalGiven): Promise<LocalHub> {
  const named = asked.config === undefined ? undefined : checked(resolve(asked.config))
  const given = { ...asked, config: named }
  const mac = await onMac()
  const binary = await installed(mac, given)
  const config = named ?? checked(await defaultConfig(binary, given))
  const read = await configured(config, given)
  const url = `http://${LOCAL}:${read.port}`
  const service = mac ? BREW : SYSTEMD
  await running(url, binary, config, service, given)
  const key = await keyed(profile, url, binary, config, read, service, given)
  await signedIn(url, key, binary, config, given)
  return {
    port: read.port,
    url: given.transport === "tailscale" ? await onTailnet(read.port, given) : undefined,
  }
}

export async function localHub(profile: string, given: LocalGiven): Promise<LocalHub | Item> {
  try {
    return await walk(profile, given)
  } catch (error) {
    if (error instanceof Gap) return error.item
    throw error
  }
}
