import { join } from "node:path"

import { starts, startsCounts } from "./budget"
import { type Boat, CONFIG_FILE, type Config } from "./config"
import { readLimits, snapshotMade } from "./jobs"
import { leadDir } from "./repo"
import { Failed, run } from "./step"
import { boatEnv, savedSnapshot } from "./vm"

export interface Item {
  readonly item: string
  readonly ok: boolean
  readonly detail: string
  readonly next: string | null
}

const CHECK_MS = 30_000
export const SIGNED_IN = "boat sign-in"
const INSTALL_BOAT = "install the boat CLI (https://docs.boat.dev), then pstack setup"
const UPGRADE_BOAT = "upgrade the boat CLI (https://docs.boat.dev), then pstack setup"
const BOAT_AT_LEAST = "1.0.180"
const RUNNER = "runners.boat"
const SIGN_BOAT_IN =
  "boat onboard in a terminal, or boat login --key-stdin < <a file holding a boat API token>"
const SNAPSHOT = "the snapshot"
const TOOLS_HELD = "the receipt's tools"
export const MAKE_SNAPSHOT = "pstack vm snapshot"
const BUILDER_TOOLS: ReadonlySet<string> = new Set(["codex", "agy"])
export const STARTS = "starts"
export const READ_STARTS = "boat limits --json"
export const JOB_NEEDS: ReadonlySet<string> = new Set(["boat", SIGNED_IN])
export const REPOSITORY: ReadonlySet<string> = new Set(["main", "origin", "git identity"])

export const ok = (item: string, detail: string): Item => ({ item, ok: true, detail, next: null })

export const missing = (item: string, detail: string, next: string): Item => ({
  item,
  ok: false,
  detail,
  next,
})

export const itemLine = (each: Item): string =>
  each.ok
    ? `${each.item}: ${each.detail}`
    : `missing ${each.item}: ${each.detail}; next: ${each.next}`

const ran = (root: string, command: readonly string[], env = process.env) =>
  run(command.join(" "), command, { cwd: root, env, quiet: true, timeoutMs: CHECK_MS })

const onPath = (name: string, install: string): Item => {
  const path = Bun.which(name)
  return path === null ? missing(name, `no ${name} on PATH`, install) : ok(name, path)
}

export const claudeOnPath = (): Item => onPath("claude", "npm install -g @anthropic-ai/claude-code")

const local = (): readonly Item[] => [
  claudeOnPath(),
  onPath("jq", "install jq (https://jqlang.org)"),
  onPath("git", "install git (https://git-scm.com)"),
]

function older(printed: string): string | undefined {
  const version = /\d+\.\d+\.\d+/u.exec(printed)?.[0]
  const below = version?.localeCompare(BOAT_AT_LEAST, "en", { numeric: true }) === -1
  return below ? version : undefined
}

async function boat(root: string): Promise<readonly Item[]> {
  if (Bun.which("boat") === null) return [missing("boat", "no boat on PATH", INSTALL_BOAT)]
  const version = await ran(root, ["boat", "--version"], boatEnv())
  if (version.code !== 0) {
    return [missing("boat", `boat --version, exit ${version.code}`, INSTALL_BOAT)]
  }
  const printed = version.stdout.trim().split("\n")[0] ?? ""
  const old = older(printed)
  const status = await ran(root, ["boat", "status", "--check"], boatEnv())
  return [
    old === undefined
      ? ok("boat", printed)
      : missing("boat", `boat ${old}, older than the ${BOAT_AT_LEAST} pstack needs`, UPGRADE_BOAT),
    status.code === 0
      ? ok(SIGNED_IN, "signed in")
      : missing(SIGNED_IN, `signed out (boat status --check, exit ${status.code})`, SIGN_BOAT_IN),
  ]
}

const PUSH = "then git push origin main"

// why: an origin's address may hold a token, which no item line may show.
const said = (stderr: string): string => {
  const first =
    stderr
      .trim()
      .split("\n")[0]
      ?.replace(/\/\/[^/@\s]+@/gu, "//") ?? ""
  return first === "" ? "" : `: ${first}`
}

async function repository(root: string): Promise<readonly Item[]> {
  const main = await ran(root, [
    "git",
    "rev-parse",
    "--verify",
    "--quiet",
    "refs/heads/main^{commit}",
  ])
  const named = await ran(root, ["git", "remote", "get-url", "origin"])
  const origin =
    named.code === 0
      ? await ran(root, ["git", "ls-remote", "origin", "HEAD"], {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        })
      : named
  const unset: string[] = []
  for (const key of ["user.name", "user.email"]) {
    const value = await ran(root, ["git", "config", key])
    if (value.code !== 0 || value.stdout.trim() === "") unset.push(key)
  }
  return [
    main.code === 0
      ? ok("main", main.stdout.trim().slice(0, 10))
      : missing("main", "no commit on main", "commit to main first"),
    named.code !== 0
      ? missing("origin", "no remote named origin", `git remote add origin <url>, ${PUSH}`)
      : origin.code === 0
        ? ok("origin", "answers")
        : missing(
            "origin",
            `origin does not answer (git ls-remote origin, exit ${origin.code})${said(origin.stderr)}`,
            `git remote set-url origin <url>, ${PUSH}`,
          ),
    unset.length === 0
      ? ok("git identity", "user.name and user.email set")
      : missing(
          "git identity",
          `no ${unset.join(" and no ")}`,
          "git config user.name <name> and git config user.email <address>",
        ),
  ]
}

async function checked(item: string, next: string, check: () => Promise<Item>): Promise<Item> {
  try {
    return await check()
  } catch (error) {
    if (!(error instanceof Failed)) throw error
    return missing(item, error.message, next)
  }
}

async function budget(root: string): Promise<readonly Item[]> {
  const dir = await leadDir(root)
  const path = join(dir, "limits.json")
  const limits = await checked(
    "limits",
    `edit ${path}, or delete it for the defaults`,
    async () => {
      const { maxJobs, dailyUsd } = readLimits(dir)
      const daily =
        dailyUsd === undefined ? "no daily dollar limit" : `$${dailyUsd.toFixed(2)} a day`
      return ok("limits", `${maxJobs} counted jobs, ${daily} (${path})`)
    },
  )
  if (!limits.ok) return [limits]
  const counted = await checked(STARTS, READ_STARTS, async () =>
    ok(STARTS, startsCounts(await starts(dir))),
  )
  return [limits, counted]
}

export const lacking = (
  holds: readonly string[] | undefined,
  needs: Readonly<Record<string, string>>,
): readonly [string, string] | undefined =>
  Object.entries(needs).find(([tool]) => holds !== undefined && !holds.includes(tool))

export async function vmItems(
  root: string,
  snapshot: string,
  builder?: string,
  tools: Readonly<Record<string, string>> = {},
): Promise<readonly Item[]> {
  const receipt = snapshotMade(await leadDir(root), snapshot)
  const receiptNote =
    receipt === undefined
      ? ""
      : `; this clone's receipt: made ${receipt.at.toISOString()} at main ${receipt.main.slice(0, 10)}`
  const saved = await checked(SNAPSHOT, "boat snapshots --all --json", async () => {
    const state = await savedSnapshot(snapshot)
    if (state === "ready") return ok(SNAPSHOT, `${snapshot} ready on boat${receiptNote}`)
    const held =
      state === undefined ? `boat lists no ${snapshot}` : `${snapshot} is ${state} on boat`
    return missing(SNAPSHOT, `${held}${receiptNote}`, MAKE_SNAPSHOT)
  })
  const holds = receipt?.holds
  const host = builder?.split("/")[0] ?? ""
  const needs = {
    ...(BUILDER_TOOLS.has(host) && builder !== undefined ? { [host]: builder } : {}),
    ...tools,
  }
  const lacks = lacking(holds, needs)
  const held =
    holds === undefined
      ? ok(
          TOOLS_HELD,
          receipt === undefined
            ? `no receipt of ${snapshot} from this clone`
            : `${snapshot}'s receipt names no tools`,
        )
      : lacks !== undefined
        ? missing(
            TOOLS_HELD,
            `${snapshot}'s receipt holds no ${lacks[0]}, which ${lacks[1]} needs`,
            MAKE_SNAPSHOT,
          )
        : ok(TOOLS_HELD, `${snapshot}'s receipt holds ${holds.join(", ") || "none of them"}`)
  return [saved, held]
}

async function boatRunner(
  root: string,
  wants: (...names: readonly string[]) => boolean,
  snapshot: string,
  tools: Readonly<Record<string, string>>,
): Promise<readonly Item[]> {
  const onBoat = await boat(root)
  const signedIn = onBoat.some((each) => each.item === SIGNED_IN && each.ok)
  return [
    ...onBoat,
    ...(wants(...REPOSITORY) ? await repository(root) : []),
    ...(signedIn && wants("limits", STARTS) ? await budget(root) : []),
    ...(signedIn && wants(SNAPSHOT, TOOLS_HELD)
      ? await vmItems(root, snapshot, undefined, tools)
      : []),
  ]
}

export async function items(
  root: string,
  runner: Config["card"]["runner"],
  boat: Boat | undefined,
  need?: ReadonlySet<string>,
  tools: Readonly<Record<string, string>> = {},
): Promise<readonly Item[]> {
  const wants = (...names: readonly string[]) =>
    need === undefined || names.some((name) => need.has(name))
  const found =
    runner === "local"
      ? local()
      : boat === undefined
        ? [
            missing(
              RUNNER,
              `${CONFIG_FILE} sets card.runner "boat" and no ${RUNNER}`,
              `set ${RUNNER}'s snapshot and checkout in ${CONFIG_FILE}, as pstack init --runner boat writes them`,
            ),
          ]
        : await boatRunner(root, wants, boat.snapshot, tools)
  return found.filter((each) => wants(each.item))
}
