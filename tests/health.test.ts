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
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { standInBoat } from "./boat"
import { type StandInHub, startHub } from "./hub"
import { CHECKOUT, PSTACK, waitFor, writeConfig } from "./vm"

const MINUTE = 60_000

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
    HUB_URL: hub.url,
  }
})

afterEach(() => {
  hub?.stop()
  rmSync(scratch, { recursive: true, force: true })
})

interface Ran {
  readonly status: number | null
  readonly output: string
}

function vm(args: readonly string[]): Ran {
  const result = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

interface Known {
  readonly symptom: string
  readonly cause: string
  readonly fix: string
}

interface Health {
  readonly healthy: boolean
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

function health(): { readonly status: number | null; readonly health: Health } {
  const ran = vm(["health", "--json"])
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

test("a hub that answers a request with no key with 401 is healthy; one that answers another status, never answers, or is down, is not, with its time", () => {
  const answered = health()
  expect(answered).toMatchObject({
    status: 0,
    health: { healthy: true, hub: { url: hub?.url, status: 401, ok: true } },
  })
  expect(answered.health.hub.ms).toBeLessThan(5_000)

  writeFileSync(join(scratch, "hub answers"), "502")
  const other = health()
  expect(other).toMatchObject({
    status: 1,
    health: { healthy: false, hub: { status: 502, ok: false } },
  })
  rmSync(join(scratch, "hub answers"))

  writeFileSync(join(scratch, "hub stalls"), "")
  const stalled = health()
  expect(stalled.status).toBe(1)
  expect(stalled.health).toMatchObject({
    healthy: false,
    hub: { status: null, ok: false },
  })
  expect(stalled.health.hub.ms).toBeGreaterThanOrEqual(5_000)
  expect(stalled.health.hub.ms).toBeLessThan(15_000)

  hub?.stop()
  hub = undefined
  const dead = health()
  expect(dead.status).toBe(1)
  expect(dead.health).toMatchObject({
    healthy: false,
    hub: { status: null, ok: false },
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
