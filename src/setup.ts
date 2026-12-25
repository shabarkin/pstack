import { parseArgs } from "node:util"
import { z } from "zod"

import { canAsk, choose, confirm } from "./ask"
import { OVER_BUDGET, paidStart } from "./budget"
import { type Boat, type Config, loadConfig } from "./config"
import { setupItems } from "./health"
import { localHub } from "./hub-setup"
import { snapshotMade } from "./jobs"
import {
  type Item,
  itemLine,
  items,
  lacking,
  MAKE_SNAPSHOT,
  REPOSITORY,
  SIGNED_IN,
  vmItems,
} from "./readiness"
import { leadDir, repositoryRoot } from "./repo"
import { SECRET_NAME } from "./secrets"
import {
  askSecrets,
  cloneProfile,
  type Hub,
  HUB_PLACE_QUESTION,
  HUB_PLACES,
  type Held,
  heldOf,
  hubPort,
  loginsOf,
  type Profile,
  readProfile,
  SIGN_IN,
  SIGN_IN_ANSWERS,
  SIGN_IN_QUESTION,
  setUpHub,
  signInSummary,
  TRANSPORTS,
  toolsOf,
  writeProfile,
} from "./sign-in"
import { Failed, fail, report, runTerminal, script } from "./step"
import { tailnet, tailscaleCli } from "./tailscale"
import { boatEnv } from "./vm"
import { snapshot } from "./vm-ops"

const USAGE =
  "usage: pstack setup [--reconfigure] [--profile <name>] [--snapshot] [--yes] [--hub forward|tailscale] [--hub-url <url>] [--port <n>] [--hub-config <path>] [--tag <tag>] [--logins claude[,codex]]"
const BOAT: ReadonlySet<string> = new Set(["boat", SIGNED_IN])
const SNAPSHOT_NEEDS: ReadonlySet<string> = new Set([SIGNED_IN, ...REPOSITORY])

const flagsSchema = z.strictObject({
  reconfigure: z.boolean(),
  snapshot: z.boolean(),
  yes: z.boolean(),
  profile: z.string().regex(SECRET_NAME).optional(),
  hub: z.enum(TRANSPORTS).optional(),
  "hub-url": z.string().optional(),
  port: z
    .string()
    .regex(/^\d{1,5}$/u)
    .transform(Number)
    .pipe(hubPort)
    .optional(),
  "hub-config": z.string().optional(),
  tag: z.string().optional(),
  logins: z.string().transform(loginsOf).optional(),
})

type Flags = z.infer<typeof flagsSchema>

const hubNamed = (flags: Flags): boolean =>
  flags.hub !== undefined ||
  flags["hub-url"] !== undefined ||
  flags.port !== undefined ||
  flags["hub-config"] !== undefined ||
  flags.tag !== undefined

const localTransport = (flags: Flags): Hub["transport"] | undefined =>
  flags["hub-url"] === undefined ? flags.hub : undefined

const profileHub = (profile: Profile | undefined): Hub | undefined =>
  profile !== undefined && "hub" in profile ? profile.hub : undefined

const answerOf = (profile: Profile | undefined): number =>
  profile !== undefined && "logins" in profile
    ? TRANSPORTS.length + 1
    : TRANSPORTS.indexOf(profileHub(profile)?.transport ?? "forward") + 1

const hubPlace = { text: HUB_PLACE_QUESTION, answeredBy: "--hub tailscale, or --hub-url <url>" }

async function placeOf(hub: Hub | undefined): Promise<number> {
  if (hub?.transport !== "tailscale") return 1
  const cli = tailscaleCli()
  return cli !== undefined && new URL(hub.url).hostname === (await tailnet(cli)).name ? 1 : 2
}

const setsUpHere = async (
  transport: Hub["transport"],
  current: Profile | undefined,
): Promise<boolean> =>
  transport === "forward" ||
  (await choose(hubPlace, HUB_PLACES, await placeOf(profileHub(current)))) === 1

function given(): Flags {
  const parsed = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(2),
        options: {
          reconfigure: { type: "boolean", default: false },
          snapshot: { type: "boolean", default: false },
          yes: { type: "boolean", default: false },
          profile: { type: "string" },
          hub: { type: "string" },
          "hub-url": { type: "string" },
          port: { type: "string" },
          "hub-config": { type: "string" },
          tag: { type: "string" },
          logins: { type: "string" },
        },
      })
    } catch {
      return fail(USAGE)
    }
  })()
  const read = flagsSchema.safeParse({ ...parsed.values })
  if (!read.success) {
    fail(
      `${read.error.issues.map((issue) => `--${issue.path.join(".")}: ${issue.message}`).join("; ")}\n${USAGE}`,
    )
  }
  if (read.data.logins !== undefined && hubNamed(read.data)) {
    fail(`--logins and the hub's flags name two modes, and a profile has one\n${USAGE}`)
  }
  if (read.data["hub-config"] !== undefined && localTransport(read.data) === undefined) {
    fail(
      `--hub-config sets up a hub on this machine: give --hub forward|tailscale and no --hub-url\n${USAGE}`,
    )
  }
  if (
    read.data.hub === undefined &&
    read.data["hub-url"] !== undefined &&
    read.data.port !== undefined
  ) {
    fail(
      `--hub-url names a hub over Tailscale and --port one through boat's forward, and a profile has one: give one of them, or --hub\n${USAGE}`,
    )
  }
  return read.data
}

const transportOf = (flags: Flags): Hub["transport"] | undefined =>
  flags.hub ??
  (flags.port !== undefined
    ? "forward"
    : flags["hub-url"] !== undefined || flags.tag !== undefined
      ? "tailscale"
      : undefined)

async function signBoatIn(root: string, boat: Boat): Promise<boolean> {
  const found = await items(root, "boat", boat, BOAT)
  if (found.some((each) => each.item === "boat" && !each.ok)) return false
  const signedOut = found.some((each) => each.item === SIGNED_IN && !each.ok)
  const question = {
    text: "boat is signed out on this machine. Sign in now (boat onboard)?",
    answeredBy: "boat login --key-stdin",
  }
  if (signedOut && canAsk() && (await confirm(question, true))) {
    runTerminal("boat onboard", ["boat", "onboard"], { cwd: root, env: boatEnv() })
  }
  return true
}

interface SignedIn {
  readonly profile: Profile | undefined
  readonly gaps: readonly Item[]
}

async function settle(
  root: string,
  name: string,
  profile: Profile,
  given: { readonly again: boolean; readonly offer: boolean; readonly held: Held },
): Promise<SignedIn> {
  const settled = await askSecrets(name, profile, given)
  if (settled.gaps.length === 0) await writeProfile(root, name, settled.profile)
  return settled
}

async function hubHere(
  root: string,
  profile: string,
  transport: Hub["transport"],
  flags: Flags,
  current: Profile | undefined,
): Promise<SignedIn> {
  const given = { transport, yes: flags.yes, port: flags.port, config: flags["hub-config"] }
  const local = await localHub(profile, given)
  if ("item" in local) return { profile: current, gaps: [local] }
  const found = { transport, url: undefined, tag: flags.tag, port: local.port }
  const hub = await setUpHub(found, { ...profileHub(current), url: local.url })
  const held = { ...heldOf(profileHub(current)), url: local.url }
  return settle(root, profile, { hub }, { again: flags.reconfigure, offer: false, held })
}

async function signInStep(root: string, flags: Flags): Promise<SignedIn> {
  const hub = { url: flags["hub-url"], tag: flags.tag, port: flags.port }
  const named = hubNamed(flags) || flags.logins !== undefined
  const profile = flags.profile ?? (await cloneProfile(root))
  const current = readProfile(profile)
  const held = heldOf(profileHub(current))
  const local = localTransport(flags)
  if (local !== undefined) return hubHere(root, profile, local, flags, current)
  const asking = canAsk()
  const keep =
    current !== undefined &&
    !named &&
    !flags.reconfigure &&
    (!asking ||
      (await confirm(
        {
          text: `Keep the VMs' sign-in (${signInSummary(profile, current)})?`,
          answeredBy: "--reconfigure",
        },
        true,
      )))
  if (keep) return settle(root, profile, current, { again: false, offer: false, held })
  if (!named && !asking) return { profile: current, gaps: [] }
  const question = {
    text: SIGN_IN_QUESTION,
    answeredBy: "--hub forward|tailscale, --hub-url <url>, or --logins claude[,codex]",
  }
  const asked = named ? undefined : await choose(question, SIGN_IN_ANSWERS, answerOf(current))
  const answered = asked === undefined ? undefined : TRANSPORTS[asked - 1]
  if (answered !== undefined && (await setsUpHere(answered, current))) {
    return hubHere(root, profile, answered, flags, current)
  }
  const transport = transportOf(flags) ?? answered
  const copies = flags.logins ?? (["claude"] as const)
  const consented =
    !flags.reconfigure && current !== undefined && "logins" in current && current.codexApiKey
  const chosen: Profile =
    transport === undefined
      ? {
          logins: [...copies],
          ...(consented && copies.includes("codex") ? { codexApiKey: true } : {}),
        }
      : { hub: await setUpHub({ transport, ...hub }, profileHub(current)) }
  return settle(root, profile, chosen, {
    again: flags.reconfigure,
    offer: asked !== undefined,
    held,
  })
}

async function snapshotStep(
  root: string,
  boat: Boat,
  flags: Flags,
  tools: Readonly<Record<string, string>>,
): Promise<void> {
  const held = await items(root, "boat", boat, SNAPSHOT_NEEDS)
  const ready = held.some((each) => each.item === SIGNED_IN) && held.every((each) => each.ok)
  if (!ready) return
  const [saved, receipt] = await vmItems(root, boat.snapshot, undefined, tools)
  if (saved?.ok === true && receipt?.ok === true) return
  if (saved?.ok !== true && saved?.next !== MAKE_SNAPSHOT) return
  if (!flags.snapshot && !canAsk()) return
  const dir = await leadDir(root)
  const starts = `It starts one ${boat.snapshotType} VM for about 10 minutes, within boat's included starts.`
  const lacks = lacking(snapshotMade(dir, boat.snapshot)?.holds, tools)
  const text =
    saved?.ok === true && lacks !== undefined
      ? `The snapshot ${boat.snapshot} holds no ${lacks[0]}, which ${lacks[1]} needs. Build it again now? ${starts}`
      : `Build the snapshot ${boat.snapshot} now? ${starts}`
  try {
    const over = await paidStart(dir)
    if (over !== undefined) {
      console.log(
        `refused: ${over}; setup starts no paid VM: wait until the window frees, or run pstack vm snapshot --over-budget yourself`,
      )
      return
    }
    if (!flags.snapshot && !(await confirm({ text, answeredBy: "--snapshot" }, true))) return
    await snapshot(root, boat)
  } catch (error) {
    if (!(error instanceof Failed)) throw error
    report(error)
  }
}

async function boatSteps(root: string, boat: Boat, flags: Flags): Promise<readonly Item[]> {
  if (!(await signBoatIn(root, boat))) return []
  const { profile, gaps } = await signInStep(root, flags)
  if (gaps.length === 0) {
    await snapshotStep(root, boat, flags, profile === undefined ? {} : toolsOf(profile))
  }
  return gaps
}

async function end(root: string, config: Config, gaps: readonly Item[]): Promise<number> {
  const { setup } = await setupItems(root, config)
  // why: a step that stopped left the sign-in as it was, and its own item says why.
  const kept = setup.filter((each) => gaps.length === 0 || each.ok || each.item !== SIGN_IN)
  const all = [...kept, ...gaps]
  for (const each of all) console.log(itemLine(each))
  const ready = all.every((each) => each.ok)
  console.log(ready ? "ready" : "not ready")
  return ready ? 0 : 1
}

export async function main(): Promise<void> {
  const flags = given()
  const root = await repositoryRoot()
  const config = loadConfig(root)
  delete process.env[OVER_BUDGET]
  const boat = config.card.runner === "boat" ? config.runners.boat : undefined
  const gaps = boat === undefined ? [] : await boatSteps(root, boat, flags)
  process.exit(await end(root, config, gaps))
}

if (import.meta.main) await script(main)
