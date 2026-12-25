import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { standInBoat } from "./boat"
import { type StandInHub, startHub } from "./hub"
import { CHECKOUT, COPIES, PSTACK, signIn, TOKEN, waitFor, writeConfig } from "./vm"

const MINUTE = 60_000
const GATE_EXIT = 69

let scratch: string
let hub: StandInHub | undefined
let root: string
let state: string
let lead: string
let env: Record<string, string>

function git(args: readonly string[], cwd = root): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

function fakeCommand(name: string, body: string): void {
  const bin = join(scratch, "fake bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "health "))
  root = join(scratch, "the core")
  state = join(scratch, "boat state")
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("GIT_"),
  )
  env = {
    ...Object.fromEntries(inherited),
    HOME: join(scratch, "home"),
    XDG_CONFIG_HOME: join(scratch, "config"),
    CODEX_HOME: join(scratch, "home", ".codex"),
    PSTACK_SECRET_STORE: "file",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  }
  mkdirSync(env.HOME ?? "", { recursive: true })
  mkdirSync(root)
  const origin = join(scratch, "the origin.git")
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "start the service"])
  git(["remote", "add", "origin", origin])
  git(["push", "--quiet", "origin", "main"])
  lead = join(root, ".git", "pstack")
  mkdirSync(lead, { recursive: true })
  writeFileSync(join(lead, "limits.json"), JSON.stringify({ poolMax: 0 }))
  mkdirSync(join(state, "vm", "job"), { recursive: true })
  git(["clone", "--quiet", root, join(state, "vm", CHECKOUT)], scratch)
  fakeCommand("boat", standInBoat(CHECKOUT))
  hub = await startHub(scratch)
  env = {
    ...env,
    PATH: `${join(scratch, "fake bin")}:${env.PATH ?? ""}`,
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
  }
  signIn(root, env, COPIES, { "claude-token": TOKEN })
})

afterEach(() => {
  hub?.stop()
  rmSync(scratch, { recursive: true, force: true })
})

interface Ran {
  readonly status: number | null
  readonly output: string
}

function vm(args: readonly string[], cwd = root, extra: Record<string, string> = {}): Ran {
  const result = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function pstack(args: readonly string[], cwd = root, extra: Record<string, string> = {}): Ran {
  const result = spawnSync(process.execPath, ["run", PSTACK, ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

interface Known {
  readonly symptom: string
  readonly cause: string
  readonly fix: string
}

interface Item {
  readonly item: string
  readonly ok: boolean
  readonly detail: string
  readonly next: string | null
}

interface Health {
  readonly healthy: boolean
  readonly setup: readonly Item[]
  readonly hub: {
    readonly url: string | null
    readonly status: number | null
    readonly ms: number | null
    readonly ok: boolean
  }
  readonly stalled: readonly {
    readonly job: string
    readonly quietMinutes: number
    readonly known: readonly Known[]
  }[]
  readonly failed: readonly {
    readonly job: string
    readonly exit?: number
    readonly known: readonly Known[]
  }[]
}

function health(
  cwd = root,
  extra: Record<string, string> = {},
): { readonly status: number | null; readonly health: Health } {
  const ran = vm(["health", "--json"], cwd, extra)
  const last = ran.output.trim().split("\n").at(-1) ?? ""
  try {
    return { status: ran.status, health: JSON.parse(last) as Health }
  } catch {
    throw new Error(`health printed no object: ${ran.output}`)
  }
}

function jobLine(
  event: "start" | "end",
  job: string,
  ago: number,
  more: Record<string, unknown> = {},
): void {
  mkdirSync(lead, { recursive: true })
  const at = new Date(Date.now() - ago).toISOString()
  appendFileSync(
    join(lead, "jobs.jsonl"),
    `${JSON.stringify({ at, event, job, type: "large", pid: process.pid, ...more })}\n`,
  )
}

function writeLog(name: string, text: string, ago = 0): void {
  const path = join(lead, "logs", "vm", `${name}.log`)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
  const when = new Date(Date.now() - ago)
  utimesSync(path, when, when)
}

function knownFailures(rows: readonly (readonly [string, string, string])[]): void {
  writeFileSync(
    join(root, "FAILURES.md"),
    [
      "# Build",
      "",
      "| Symptom | Cause | Fix |",
      "| --- | --- | --- |",
      "| `a table before it` | none | Not a known failure. |",
      "",
      "### Known failures",
      "",
      "| Symptom | Cause | Fix |",
      "| --- | --- | --- |",
      ...rows.map((row) => `| ${row.join(" | ")} |`),
      "",
      "## The next part",
      "",
      "| `a table after it` | none | Not a known failure either. |",
      "",
    ].join("\n"),
  )
}

const SIGN_IN: readonly [string, string, string] = [
  "`acme sign-in lapsed`, `401 Unauthorized`",
  "The acme sign-in expired.",
  "Sign acme in again.",
]
const QUIET: readonly [string, string, string] = [
  "`tests across` with no `(pass)` line",
  "bun ran quiet.",
  "Run it loud.",
]
const CACHE: readonly [string, string, string] = [
  "`cache miss` and `offline`",
  "The cache lost its wheels.",
  "Warm the cache.",
]
const known = ([symptom, cause, fix]: readonly [string, string, string]): Known => ({
  symptom,
  cause,
  fix,
})

function vmLater(args: readonly string[]): Promise<number | null> {
  const child = spawn(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env,
    stdio: "ignore",
  })
  return new Promise((done) => child.on("exit", (code) => done(code)))
}

function frames(name: string, output: readonly string[], exitCode: number): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  const lines = [
    ...output.map((data) => ({ type: "stdout", data })),
    { type: "exit", exitCode },
  ].map((frame) => `${JSON.stringify(frame)}\n`)
  writeFileSync(join(state, "frames", name), lines.join(""))
}

const boatCalls = (): readonly string[] =>
  existsSync(join(state, "args"))
    ? readFileSync(join(state, "args"), "utf8").trim().split("\n")
    : []

const missing = (setup: readonly Item[]) =>
  setup.filter((each) => !each.ok).map(({ item, next }) => ({ item, next }))

const BOAT_ITEMS = [
  "boat",
  "boat sign-in",
  "main",
  "origin",
  "git identity",
  "limits",
  "starts",
  "the snapshot",
  "the receipt's tools",
  "the VMs' sign-in",
]

const logOf = (name: string): string => {
  const path = join(lead, "logs", "vm", `${name}.log`)
  return existsSync(path) ? readFileSync(path, "utf8") : ""
}

test("a job's log holds what the job has printed while it still runs", async () => {
  frames("land-gate-x", ["the first scenario passed\n", "the last scenario passed\n"], 0)
  mkdirSync(join(state, "hold"), { recursive: true })
  writeFileSync(join(state, "hold", "land-gate-x"), "")
  const exited = vmLater(["job", "land-gate-x", "main", "--", "true"])
  await waitFor(
    () => logOf("land-gate-x").includes("the first scenario passed"),
    "the job's first line",
  )
  expect(logOf("land-gate-x")).not.toContain("the last scenario passed")
  rmSync(join(state, "hold", "land-gate-x"))
  expect(await exited).toBe(0)
  expect(logOf("land-gate-x")).toBe(
    "the first scenario passed\nthe last scenario passed\n== exit 0\n",
  )
}, 60_000)

test("a running job whose log has had no new line for 21 minutes is reported stalled, and one quiet for 19 is not", () => {
  jobLine("start", "card-quiet", 40 * MINUTE, { card: "quiet" })
  writeLog("card-quiet", "== build: working, 5 min\n", 21 * MINUTE)
  jobLine("start", "land-gate-busy", 40 * MINUTE)
  writeLog("land-gate-busy", "(pass) a case\n", MINUTE)
  jobLine("start", "land-pages-new", 25 * MINUTE)
  const stalled = health()
  expect(stalled.status).toBe(1)
  expect(stalled.health.healthy).toBe(false)
  expect(stalled.health.hub.ok).toBe(true)
  expect(stalled.health.stalled.map(({ job, quietMinutes }) => ({ job, quietMinutes }))).toEqual([
    { job: "card-quiet", quietMinutes: 21 },
    { job: "land-pages-new", quietMinutes: 25 },
  ])
  expect(stalled.health.failed).toEqual([])

  writeLog("card-quiet", "== build: working, 5 min\n", 19 * MINUTE)
  jobLine("end", "land-pages-new", 0, { exit: 0 })
  writeLog("land-pages-new", "(pass) a page\n== exit 0\n")
  const healthy = health()
  expect(healthy.status).toBe(0)
  expect(healthy.health).toMatchObject({ healthy: true, stalled: [], failed: [] })
}, 60_000)

test("a job whose vm was killed before its end line is reported failed, never stalled", async () => {
  const killed = Bun.spawn(["true"])
  await killed.exited
  jobLine("start", "batchrun-main-x-1", 40 * MINUTE, { pid: killed.pid })
  writeLog("batchrun-main-x-1", "== build: working\n", 30 * MINUTE)
  const report = health()
  expect(report.status).toBe(1)
  expect(report.health.stalled).toEqual([])
  expect(report.health.failed.map(({ job }) => job)).toEqual(["batchrun-main-x-1"])
}, 60_000)

test("with a sign-in profile health probes the profile's hub with its hub-key for Claude: a 200 listing a claude- model is healthy, its sign-in item ok naming the hub over Tailscale, and the hub saw that key alone; with a hub that sends its headers and stalls its body past 5 s, or is down, it is not, the item naming the hub's address", () => {
  const key = `made-up-hub-key-${process.pid}`
  const extra = { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME ?? "" }
  writeFileSync(join(lead, "sign-in.json"), '{ "profile": "health-profile" }')
  mkdirSync(join(extra.XDG_CONFIG_HOME, "pstack", "profiles"), { recursive: true })
  writeFileSync(
    join(extra.XDG_CONFIG_HOME, "pstack", "profiles", "health-profile.json"),
    JSON.stringify({ hub: { transport: "tailscale", url: hub?.url, tag: "tag:test" } }),
  )
  for (const [name, value] of [
    ["hub-key", key],
    ["tailscale-auth-key", `made-up-auth-key-${process.pid}`],
  ]) {
    const set = spawnSync(process.execPath, ["run", PSTACK, "secret", "set", name ?? ""], {
      cwd: root,
      env: { ...env, ...extra },
      input: value,
      encoding: "utf8",
    })
    expect(set.status, set.stderr).toBe(0)
  }
  writeFileSync(join(scratch, "hub key"), key)
  writeFileSync(join(scratch, "hub models"), JSON.stringify(["gpt-test", "claude-test"]))
  const ready = health(root, extra)
  expect(ready).toMatchObject({
    status: 0,
    health: { healthy: true, hub: { url: hub?.url, status: 200, ok: true } },
  })
  expect(ready.health.setup.find(({ item }) => item === "the VMs' sign-in")).toMatchObject({
    ok: true,
    detail: expect.stringContaining("the hub over Tailscale"),
  })
  expect(new Set(readFileSync(join(scratch, "hub seen"), "utf8").trim().split("\n"))).toEqual(
    new Set([`Bearer ${key}`]),
  )

  writeFileSync(join(scratch, "hub stalls its body"), "")
  const stalled = health(root, extra)
  expect(stalled).toMatchObject({
    status: 1,
    health: { healthy: false, hub: { url: hub?.url, status: null, ok: false } },
  })
  expect(stalled.health.hub.ms).toBeGreaterThanOrEqual(5_000)
  expect(stalled.health.hub.ms).toBeLessThan(15_000)
  expect(stalled.health.setup.find(({ item }) => item === "the VMs' sign-in")?.detail).toBe(
    `no answer from ${hub?.url} within 5 s`,
  )

  const url = hub?.url
  hub?.stop()
  hub = undefined
  const down = health(root, extra)
  expect(down).toMatchObject({
    status: 1,
    health: { healthy: false, hub: { url, status: null, ok: false } },
  })
  expect(down.health.setup.find(({ item }) => item === "the VMs' sign-in")).toMatchObject({
    ok: false,
    detail: `no answer from ${url} within 5 s`,
  })
}, 60_000)

test("an ended job with no result is failed, with the rows of the Known failures table its log matches", () => {
  knownFailures([SIGN_IN, QUIET, CACHE])
  jobLine("end", "card-auth", 30 * MINUTE, { card: "auth", exit: 1 })
  writeLog(
    "card-auth",
    "== build: exit 1, $0.1, 2 turns\nAPI Error: 401 Unauthorized\na table before it, a table after it\n== exit 1\n",
  )
  jobLine("end", "land-gate-lost", 30 * MINUTE, { exit: 1 })
  writeLog("land-gate-lost", "12 tests across 3 files\n")
  jobLine("end", "land-pages-cache", 30 * MINUTE, { exit: 1 })
  writeLog("land-pages-cache", "a cache miss\n")
  jobLine("end", "card-passed", 30 * MINUTE, { card: "passed", exit: 0 })
  writeLog("card-passed", "REVIEW-VERDICT: PASS\n== passed: PASS at abc1234\n== exit 0\n")
  jobLine("end", "card-changes", 30 * MINUTE, { card: "changes", exit: 2 })
  writeLog("card-changes", "REVIEW-VERDICT: CHANGES\n== exit 2\n")
  jobLine("end", "card-limited", 30 * MINUTE, { card: "limited", exit: 75 })
  writeLog("card-limited", "You have hit your usage limit.\n== exit 75\n")
  jobLine("end", "land-gate-red", 30 * MINUTE, { exit: 1 })
  writeLog("land-gate-red", "(pass) a\n(fail) b\n2 tests across 1 file\n== exit 1\n")
  jobLine("end", "card-old", 25 * 60 * MINUTE, { card: "old", exit: 1 })
  writeLog("card-old", "401 Unauthorized\n")

  const ran = health()
  expect(ran.status).toBe(1)
  expect(ran.health.stalled).toEqual([])
  expect(ran.health.failed.map(({ job, known }) => ({ job, known }))).toEqual([
    { job: "card-auth", known: [known(SIGN_IN)] },
    { job: "land-gate-lost", known: [known(QUIET)] },
    { job: "land-pages-cache", known: [] },
  ])

  writeLog("land-pages-cache", "a cache miss while offline\n")
  writeLog("land-gate-lost", "(pass) a\n12 tests across 3 files\n")
  expect(health().health.failed.map(({ job, known }) => ({ job, known }))).toEqual([
    { job: "card-auth", known: [known(SIGN_IN)] },
    { job: "land-gate-lost", known: [] },
    { job: "land-pages-cache", known: [known(CACHE)] },
  ])
}, 60_000)

test("vm card prints the fix of each known failure its failed job's log holds, from the table the repository's config names (card-job.ts)", () => {
  knownFailures([SIGN_IN, QUIET])
  frames("card-demo", ["== build: exit 1, $0.1, 2 turns\nAPI Error: 401 Unauthorized\n"], 1)
  const failed = vm(["card", "demo"])
  expect(failed.status, failed.output).toBe(1)
  expect(failed.output).toContain("Sign acme in again.")
  expect(failed.output).not.toContain("Run it loud.")
  expect(logOf("card-demo")).toBe(
    "== build: exit 1, $0.1, 2 turns\nAPI Error: 401 Unauthorized\n== exit 1\n",
  )
}, 60_000)

test("with boat signed out health exits 1, its setup naming boat's sign-in missing with boat onboard in a terminal or boat login from a token's file next, and asks boat for no limits", () => {
  writeFileSync(join(state, "signed-out"), "")
  const ran = health()
  expect(ran.status).toBe(1)
  expect(ran.health.healthy).toBe(false)
  expect(missing(ran.health.setup)).toEqual([
    {
      item: "boat sign-in",
      next: "boat onboard in a terminal, or boat login --key-stdin < <a file holding a boat API token>",
    },
  ])
  expect(ran.health.setup.map(({ item }) => item)).not.toContain("starts")
  expect(boatCalls().filter((call) => call.startsWith("limits"))).toEqual([])
}, 60_000)

test("with no commit on main, an origin that does not answer and no git identity health names each with its next step, git remote set-url for the origin that does not answer and git remote add once there is none, and a linked worktree's health reads the same pstack folder", () => {
  const tree = join(scratch, "a linked tree")
  git(["worktree", "add", "--quiet", "-b", "other", tree])
  git(["branch", "-m", "main", "trunk"])
  git(["remote", "set-url", "origin", join(scratch, "no origin.git")])
  writeFileSync(env.GIT_CONFIG_GLOBAL ?? "", "")
  const gaps = [
    { item: "main", next: "commit to main first" },
    { item: "origin", next: "git remote set-url origin <url>, then git push origin main" },
    {
      item: "git identity",
      next: "git config user.name <name> and git config user.email <address>",
    },
  ]
  const here = health()
  expect(here.status).toBe(1)
  expect(missing(here.health.setup)).toEqual(gaps)
  expect(here.health.setup.find(({ item }) => item === "origin")?.detail).toContain(
    "does not answer",
  )

  writeFileSync(join(lead, "limits.json"), JSON.stringify({ maxJobs: 0 }))
  const linked = health(tree)
  expect(linked.status).toBe(1)
  expect(missing(linked.health.setup).map(({ item }) => item)).toEqual([
    ...gaps.map(({ item }) => item),
    "limits",
  ])

  git(["remote", "remove", "origin"])
  expect(missing(health().health.setup).find(({ item }) => item === "origin")?.next).toBe(
    "git remote add origin <url>, then git push origin main",
  )
}, 60_000)

test("signed in with everything present health exits 0 with every item ok and the starts line from boat limits; a boat limits that fails makes only the starts item missing", () => {
  writeFileSync(
    join(state, "limits"),
    JSON.stringify({
      canStart: true,
      nextStartDollars: 0,
      packBalanceDollars: 40,
      starts: { day: { used: 12, limit: 840 } },
    }),
  )
  const ready = health()
  expect(ready.status).toBe(0)
  expect(ready.health.healthy).toBe(true)
  expect(ready.health.setup.map(({ item, ok }) => ({ item, ok }))).toEqual(
    BOAT_ITEMS.map((item) => ({ item, ok: true })),
  )
  expect(ready.health.setup.find(({ item }) => item === "starts")?.detail).toContain(
    "12 of 840 in 24 h",
  )

  writeFileSync(join(state, "limits-fails"), "")
  const failing = health()
  expect(failing.status).toBe(1)
  expect(failing.health.setup.map(({ item, ok }) => ({ item, ok }))).toEqual(
    BOAT_ITEMS.map((item) => ({ item, ok: item !== "starts" })),
  )
  expect(failing.health.hub.ok).toBe(true)
}, 60_000)

test("with the local runner health checks claude, jq and git on PATH, naming one missing with its install step, and calls no boat", () => {
  const bin = join(scratch, "local bin")
  mkdirSync(bin)
  for (const name of ["git", "sh"]) symlinkSync(Bun.which(name) ?? name, join(bin, name))
  symlinkSync(join(scratch, "fake bin", "boat"), join(bin, "boat"))
  writeFileSync(join(bin, "jq"), "#!/bin/sh\n")
  chmodSync(join(bin, "jq"), 0o755)
  writeConfig(root, "local")
  const without = health(root, { PATH: bin })
  expect(without.status).toBe(1)
  expect(without.health.setup.map(({ item, ok }) => ({ item, ok }))).toEqual([
    { item: "claude", ok: false },
    { item: "jq", ok: true },
    { item: "git", ok: true },
  ])
  expect(missing(without.health.setup)).toEqual([
    { item: "claude", next: "npm install -g @anthropic-ai/claude-code" },
  ])

  writeFileSync(join(bin, "claude"), "#!/bin/sh\n")
  chmodSync(join(bin, "claude"), 0o755)
  expect(health(root, { PATH: bin }).status).toBe(0)
  expect(boatCalls()).toEqual([])
}, 60_000)

test("with the local runner, runners.boat still set and a sign-in.json naming no profile, health is healthy on claude, jq and git alone and prints no hub line, and setup is ready", () => {
  const bin = join(scratch, "local bin")
  mkdirSync(bin)
  for (const name of ["git", "sh"]) symlinkSync(Bun.which(name) ?? name, join(bin, name))
  for (const name of ["claude", "jq"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n")
    chmodSync(join(bin, name), 0o755)
  }
  writeConfig(root, "local")
  writeFileSync(join(lead, "sign-in.json"), '{ "profile": "no-such-profile" }')
  const local = { PATH: bin }
  const ready = health(root, local)
  expect(ready.status).toBe(0)
  expect(ready.health.setup.map(({ item, ok }) => ({ item, ok }))).toEqual([
    { item: "claude", ok: true },
    { item: "jq", ok: true },
    { item: "git", ok: true },
  ])
  expect(vm(["health"], root, local).output).not.toMatch(/^hub /mu)
  const set = pstack(["setup"], root, local)
  expect(set.status, set.output).toBe(0)
  expect(set.output).toMatch(/^ready$/mu)
}, 60_000)

test("with the boat runner and no runners.boat, health and setup are not ready, naming runners.boat and pstack init --runner boat", () => {
  const file = join(root, "pstack.config.ts")
  const text = readFileSync(file, "utf8").replace(/ {2}runners: \{[\s\S]*$/u, "  runners: {},\n}\n")
  writeFileSync(file, text)
  const report = health()
  expect(report.status).toBe(1)
  expect(report.health.setup.find(({ item }) => item === "runners.boat")).toMatchObject({
    ok: false,
    next: expect.stringContaining("pstack init --runner boat"),
  })
  const set = pstack(["setup"])
  expect(set.status, set.output).toBe(1)
  expect(set.output).toMatch(/^not ready$/mu)
  expect(set.output).toContain("missing runners.boat: ")
}, 60_000)

test("a boat older than 1.0.180 is health's missing boat item, naming its upgrade, and leaves setup not ready", () => {
  writeFileSync(join(state, "version"), "boat 1.0.170\n")
  const report = health()
  expect(report.status).toBe(1)
  expect(report.health.setup.find(({ item }) => item === "boat")).toEqual({
    item: "boat",
    ok: false,
    detail: "boat 1.0.170, older than the 1.0.180 pstack needs",
    next: "upgrade the boat CLI (https://docs.boat.dev), then pstack setup",
  })
  const set = pstack(["setup"])
  expect(set.status, set.output).toBe(1)
  expect(set.output).toMatch(/^not ready$/mu)
}, 60_000)

test("a profile of the hub over Tailscale holding no hub-key and a receipt holding no tailscale are both missing in health, and a card job is refused with the gate's code before boat new, naming both", () => {
  const profile = "tailnet-profile"
  writeFileSync(join(lead, "sign-in.json"), JSON.stringify({ profile }))
  const profiles = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  mkdirSync(profiles, { recursive: true })
  writeFileSync(
    join(profiles, `${profile}.json`),
    JSON.stringify({ hub: { transport: "tailscale", url: hub?.url, tag: "tag:test" } }),
  )
  writeFileSync(
    join(lead, "snapshot.json"),
    JSON.stringify({
      snapshot: "a-snapshot",
      at: new Date().toISOString(),
      main: git(["rev-parse", "main"]),
      holds: ["git", "claude", "codex", "agy"],
    }),
  )
  const gaps = [
    {
      item: "the receipt's tools",
      detail: "a-snapshot's receipt holds no tailscale, which the hub over Tailscale needs",
    },
    { item: "the VMs' sign-in", detail: `profile ${profile} holds no hub-key` },
  ]
  const report = health()
  expect(report.status).toBe(1)
  expect(
    gaps.map((gap) => report.health.setup.find(({ item }) => item === gap.item)),
  ).toMatchObject(gaps.map((gap) => ({ ...gap, ok: false })))

  const refused = vm(["card", "demo"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(
    gaps.filter(({ item, detail }) => !refused.output.includes(`missing ${item}: ${detail}`)),
  ).toEqual([])
  expect(boatCalls().filter((call) => call.startsWith("new "))).toEqual([])
}, 60_000)

test("with no pstack.config.ts setup and health exit 1 naming pstack init", () => {
  rmSync(join(root, "pstack.config.ts"))
  const set = pstack(["setup"])
  expect(set.status, set.output).toBe(1)
  expect(set.output).toContain("pstack init")
  const report = vm(["health"])
  expect(report.status, report.output).toBe(1)
  expect(report.output).toContain("pstack init")
}, 60_000)

test("pstack --help exits 0 naming its commands, board, init, setup and vm among them", () => {
  const help = pstack(["--help"])
  expect(help.status, help.output).toBe(0)
  expect(help.output.split(/[^a-z-]+/u)).toEqual(
    expect.arrayContaining(["board", "init", "setup", "vm"]),
  )
}, 60_000)
