import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { loadConfig } from "../src/config"
import { readRows, spendRefusal, spentToday } from "../src/jobs"
import { landing } from "../src/land"
import { lanes } from "../src/lanes"
import { poolOf, take } from "../src/pool"
import { standInBoat, UNDER_BUDGET } from "./boat"
import { startHub } from "./hub"
import { CHECKOUT, COPIES, PSTACK, POOL, signIn, TOKEN, waitFor, writeConfig } from "./vm"

const GATE_EXIT = 69
const SIGNED_IN = resolve(import.meta.dir, "signed-in.ts")

let scratch: string
let root: string
let origin: string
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

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "start gate "))
  root = join(scratch, "the core")
  origin = join(scratch, "the origin.git")
  state = join(scratch, "boat state")
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("GIT_") && entry[0] !== "PSTACK_OVER_BUDGET",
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
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "start the service"])
  git(["remote", "add", "origin", origin])
  git(["push", "--quiet", "origin", "main"])
  lead = join(root, ".git", "pstack")
  mkdirSync(join(state, "vm", "job"), { recursive: true })
  git(["clone", "--quiet", root, join(state, "vm", CHECKOUT)], scratch)
  fakeCommand("boat", standInBoat(CHECKOUT))
  env = {
    ...env,
    PATH: `${join(scratch, "fake bin")}:${env.PATH ?? ""}`,
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
  }
  signIn(root, env, COPIES, { "claude-token": TOKEN })
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

interface Ran {
  readonly status: number | null
  readonly output: string
}

function vm(args: readonly string[], extra: Record<string, string> = {}): Ran {
  const result = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function vmLater(args: readonly string[]): {
  readonly pid: number
  readonly exited: Promise<number | null>
  readonly kill: (signal: NodeJS.Signals) => void
} {
  const child = spawn(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env,
    stdio: "ignore",
  })
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)))
  return { pid: child.pid ?? 0, exited, kill: (signal) => child.kill(signal) }
}

function vmWatched(args: readonly string[]): {
  readonly output: () => string
  readonly exited: Promise<number | null>
} {
  const child = spawn(process.execPath, ["run", PSTACK, "vm", ...args], { cwd: root, env })
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)))
  return { output: () => output, exited }
}

function listVms(names: readonly string[], stopped: readonly string[] = []): void {
  const vms = [...names.map((name) => ({ id: name, name, state: "idle" }))]
  for (const name of stopped) vms.push({ id: name, name, state: "stopped" })
  writeFileSync(join(state, "list"), JSON.stringify(vms))
}

function frames(name: string, output: string, exitCode: number): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  writeFileSync(
    join(state, "frames", name),
    `${JSON.stringify({ type: "stdout", data: output })}\n${JSON.stringify({ type: "exit", exitCode })}\n`,
  )
}

const boatCalls = (): readonly string[] =>
  existsSync(join(state, "args"))
    ? readFileSync(join(state, "args"), "utf8").trim().split("\n")
    : []

const made = (): readonly string[] =>
  boatCalls().flatMap((call) => /^new .*--name (\S+)/u.exec(call)?.[1] ?? [])

const ttls = (): readonly number[] =>
  boatCalls().flatMap((call) => {
    const ttl = /^new .*--ttl (\d+)/u.exec(call)?.[1]
    return ttl === undefined ? [] : [Number(ttl)]
  })

const deleted = (): readonly string[] =>
  boatCalls().flatMap((call) => /^delete (\S+) --yes$/u.exec(call)?.[1] ?? [])

interface JobLine {
  readonly at: string
  readonly event: "start" | "end"
  readonly job: string
  readonly card?: string
  readonly builder?: string
  readonly type: string
  readonly pid: number
  readonly ttl?: number
  readonly exit?: number
  readonly usd?: number
  readonly window?: number
  readonly resets?: string
  readonly kept?: boolean
  readonly vm?: string
  readonly on?: string
  readonly made?: boolean
  readonly freed?: boolean
}

const jobs = (): readonly JobLine[] =>
  existsSync(join(lead, "jobs.jsonl"))
    ? readFileSync(join(lead, "jobs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as JobLine)
    : []

function writeLead(files: Readonly<Record<string, string>>): void {
  mkdirSync(lead, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(lead, name), text)
}

const jobLine = (line: Partial<JobLine> & Pick<JobLine, "event" | "job">): string =>
  `${JSON.stringify({ at: new Date().toISOString(), type: "large", pid: 1, ...line })}\n`

const deadPid = (): number => spawnSync("true").pid

const PASSED =
  "== build: exit 0, $1.25, 12 turns\nbuilt\n== review-1: exit 0, $0.5, 3 turns\nREVIEW-VERDICT: PASS\n"

test("with 4 counted VMs listed a card job makes no VM and exits with the gate's code, and a land VM and a stopped batch VM do not count", () => {
  frames("card-demo", PASSED, 0)
  listVms(["card-a", "shape-b", "batch-c", "card-d", "land-gate-x"])
  const refused = vm(["card", "demo"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("at the limit of 4")
  expect(made()).toEqual([])
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  frames("batchrun-main-abc-1", "ran\n", 0)
  const run = vm(["job", "batchrun-main-abc-1", "main", "--", "true"])
  expect(run.status, run.output).toBe(0)
  expect(made()).toEqual(["batchrun-main-abc-1"])

  listVms(
    ["card-a", "shape-b", "batch-c", "land-gate-x", "pages-tabs-x"],
    ["batch-kept-1", "batch-kept-2"],
  )
  const started = vm(["card", "demo"])
  expect(started.status, started.output).toBe(0)
  expect(made()).toEqual(["batchrun-main-abc-1", "card-demo"])
}, 60_000)

test("a VM start is refused with the gate's code, before boat new and its start line, while boat allows none, the day's starts reach startsPerDay (700 unless limits.json names one) or the next start costs, naming the count and the wallet, including when nextStartDollars is null; --over-budget before the command's -- or PSTACK_OVER_BUDGET starts it, a machinery job's VM living 1 hour", () => {
  writeLead({ "limits.json": JSON.stringify({ poolMax: 0 }) })
  frames("land-gate-a", "ran\n", 0)
  const boatSays = (used: number, more: Record<string, unknown> = {}) =>
    writeFileSync(
      join(state, "limits"),
      JSON.stringify({
        canStart: true,
        nextStartDollars: 0,
        packBalanceDollars: 45.99,
        starts: { day: { used, limit: 840 } },
        ...more,
      }),
    )
  const status = (more: readonly string[] = [], extra: Record<string, string> = {}) =>
    vm(["job", "land-gate-a", "main", ...more, "--", "true"], extra).status
  boatSays(700)
  const refused = vm(["job", "land-gate-a", "main", "--", "true"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("700 of 840")
  expect(refused.output).toContain("$45.99")
  boatSays(3, { nextStartDollars: 0.03 })
  expect(status()).toBe(GATE_EXIT)
  boatSays(3, { canStart: false })
  expect(status()).toBe(GATE_EXIT)
  boatSays(1000, {
    canStart: false,
    nextStartDollars: null,
    packBalanceDollars: 0,
    startWindowFull: { freesAt: "2026-01-02T03:04:05.000Z" },
  })
  const depleted = vm(["job", "land-gate-a", "main", "--", "true"])
  expect(depleted.status, depleted.output).toBe(GATE_EXIT)
  expect(depleted.output).toContain("1000 of 840")
  expect(depleted.output).toContain("starts blocked")
  expect(depleted.output).toContain("$0.00")
  expect(depleted.output).toContain("2026-01-02T03:04:05.000Z")
  const depletedPs = vm(["ps", "--json"])
  expect(depletedPs.status, depletedPs.output).toBe(0)
  expect(JSON.parse(depletedPs.output.trim().split("\n").at(-1) ?? "{}").starts).toMatchObject({
    used: 1000,
    limit: 840,
    nextUsd: null,
    walletUsd: 0,
    over: true,
  })
  expect(vm(["job", "land-gate-a", "main", "--", "true", "--over-budget"]).status).toBe(GATE_EXIT)
  writeLead({ "limits.json": JSON.stringify({ startsPerDay: 800, poolMax: 0 }) })
  boatSays(800)
  expect(status()).toBe(GATE_EXIT)
  expect(made()).toEqual([])
  expect(jobs()).toEqual([])

  boatSays(799)
  expect(status()).toBe(0)
  boatSays(900, { nextStartDollars: 0.05 })
  expect(status(["--over-budget"])).toBe(0)
  expect(status([], { PSTACK_OVER_BUDGET: "1" })).toBe(0)
  expect(made()).toEqual(["land-gate-a", "land-gate-a", "land-gate-a"])
  expect(ttls()).toEqual([3_600, 3_600, 3_600])
  const ps = JSON.parse(vm(["ps", "--json"]).output.trim().split("\n").at(-1) ?? "{}")
  expect(ps.starts).toMatchObject({ used: 900, limit: 840, budget: 800, walletUsd: 45.99 })
}, 60_000)

function pooled(count = 1): void {
  const up = vm(["pool", "up", String(count)])
  expect(up.status, up.output).toBe(0)
  listVms(Array.from({ length: count }, (_, k) => `${POOL}${k + 1}`))
}

const extended = (): readonly string[] =>
  boatCalls().filter((call) => /^(?:new|extend) |^exec \S+ --kill /u.test(call))

const overBudget = JSON.stringify({
  canStart: true,
  nextStartDollars: 0.05,
  packBalanceDollars: 40,
  starts: { day: { used: 900, limit: 840 } },
})

test("by default a machinery job grows the warm pool up to poolMax without pool up, runs the repository's prelude, gives the VM back for 1200 idle seconds and the next job reuses it: one boat new for two jobs, ignored build output and temporary files gone while node_modules stays; a VM made before snapshot.json's snapshot takes no job and a new pool VM replaces it; past the start budget a freed pool VM still takes a job and with none the job is refused with the gate's code", () => {
  const first = vm([
    ...["job", "land-gate-a", "main", "--", "sh", "-c"],
    'mkdir -p dist node_modules/pkg && echo built > dist/out && echo kept > node_modules/pkg/warm && printf %s "$TOOL_HOME" > "$HOME/tool-home" && echo x > "$TMPDIR/x" && printf %s "$TMPDIR/x" > "$HOME/left"',
  ])
  expect(first.status, first.output).toBe(0)
  const home = join(state, `${POOL}1`)
  expect(readFileSync(join(home, "tool-home"), "utf8")).toBe(join(home, ".tool"))
  const left = readFileSync(join(home, "left"), "utf8").trim()
  expect([left.startsWith(home), existsSync(left)]).toEqual([true, false])
  const kept = "test ! -e dist/out && test -e node_modules/pkg/warm"
  const second = vm(["job", "land-gate-b", "main", "--", "sh", "-c", kept])
  expect(second.status, second.output).toBe(0)
  expect(made()).toEqual([`${POOL}1`])
  expect(deleted()).toEqual([])
  const ps = JSON.parse(vm(["ps", "--json"]).output.trim().split("\n").at(-1) ?? "{}")
  expect([ps.pool, ps.jobs]).toEqual([{ vms: 1, free: 1 }, []])
  expect(extended()).toEqual([
    expect.stringMatching(new RegExp(`^new .*--name ${POOL}1 --ttl 3600 --type default`, "u")),
    `exec ${POOL}1 --kill 42`,
    `extend ${POOL}1 --ttl 1200`,
    `extend ${POOL}1 --ttl 3600`,
    `exec ${POOL}1 --kill 42`,
    `extend ${POOL}1 --ttl 1200`,
  ])
  expect(
    jobs().map(({ event, job, on, made, freed }) => ({ event, job, on, made, freed })),
  ).toEqual([
    { event: "start", job: "land-gate-a", on: `${POOL}1`, made: true, freed: undefined },
    { event: "end", job: "land-gate-a", on: `${POOL}1`, made: undefined, freed: true },
    { event: "start", job: "land-gate-b", on: `${POOL}1`, made: false, freed: undefined },
    { event: "end", job: "land-gate-b", on: `${POOL}1`, made: undefined, freed: true },
  ])
  const main = git(["rev-parse", "main"])
  const at = new Date().toISOString()
  writeLead({ "snapshot.json": JSON.stringify({ snapshot: "a-snapshot", at, main }) })
  expect(vm(["job", "land-gate-n", "main", "--", "true"]).status).toBe(0)
  expect([made(), deleted()]).toEqual([[`${POOL}1`, `${POOL}2`], []])
  expect(jobs().at(-1)).toMatchObject({ job: "land-gate-n", on: `${POOL}2`, freed: true })

  writeFileSync(join(state, "limits"), overBudget)
  expect(vm(["job", "land-gate-c", "main", "--", "true"]).status).toBe(0)
  expect(jobs().at(-1)).toMatchObject({ job: "land-gate-c", on: `${POOL}2`, freed: true })
  listVms([])
  const refused = vm(["job", "land-gate-d", "main", "--", "true"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("900 of 840")
  expect(made()).toEqual([`${POOL}1`, `${POOL}2`])
}, 60_000)

test("the elastic pool grows up to poolMax in parallel, queues extra jobs behind busy VMs and reuses freed ones, and waits for a busy pool VM instead of failing past the start budget", async () => {
  writeLead({ "limits.json": JSON.stringify({ poolMax: 2 }) })
  mkdirSync(join(state, "hold"), { recursive: true })
  for (const k of [1, 2]) {
    frames(`${POOL}${k}`, "ran\n", 0)
    writeFileSync(join(state, "hold", `${POOL}${k}`), "")
  }
  const first = vmLater(["job", "land-gate-1", "main", "--", "true"])
  const second = vmLater(["job", "land-gate-2", "main", "--", "true"])
  const started = (name: string) =>
    jobs().some((line) => line.event === "start" && line.job === name)
  await waitFor(
    () => started("land-gate-1") && started("land-gate-2") && made().length === 2,
    "two elastic pool jobs",
  )
  expect([...made()].sort()).toEqual([`${POOL}1`, `${POOL}2`])
  const firstOn = jobs().find((line) => line.job === "land-gate-1")?.on ?? ""
  const secondOn = jobs().find((line) => line.job === "land-gate-2")?.on ?? ""

  const third = vmWatched(["job", "land-gate-3", "main", "--", "true"])
  await waitFor(() => third.output().includes("waiting"), "the third job waiting on poolMax")
  expect(made()).toHaveLength(2)

  rmSync(join(state, "hold", firstOn))
  expect(await first.exited).toBe(0)
  expect(await third.exited).toBe(0)
  expect(made()).toHaveLength(2)
  expect(
    jobs()
      .filter((line) => line.job === "land-gate-3")
      .at(-1),
  ).toMatchObject({
    event: "end",
    on: firstOn,
    freed: true,
  })
  rmSync(join(state, "hold", secondOn))
  expect(await second.exited).toBe(0)

  listVms([`${POOL}1`])
  writeFileSync(join(state, "limits"), overBudget)
  writeLead({
    "limits.json": JSON.stringify({ poolMax: 2 }),
    "jobs.jsonl": jobLine({
      event: "start",
      job: "land-gate-busy",
      on: `${POOL}1`,
      made: true,
      type: "default",
      pid: process.pid,
    }),
  })
  const queued = vmWatched(["job", "land-gate-4", "main", "--", "true"])
  await waitFor(
    () => queued.output().includes("waiting"),
    "over-budget job waiting on busy pool VM",
  )
  appendFileSync(
    join(lead, "jobs.jsonl"),
    jobLine({
      event: "end",
      job: "land-gate-busy",
      on: `${POOL}1`,
      type: "default",
      exit: 0,
      freed: true,
    }),
  )
  expect(await queued.exited).toBe(0)
  expect(made()).toHaveLength(2)
}, 60_000)

test("vm pool up <n> [--type <size>] brings that type's pool to n VMs, each made with the pool's 1200 idle seconds and given back, named by the first number no listed or starting VM holds, and makes none for a VM free or one a job runs on; past the start budget it is refused with the gate's code before any boat new, and --over-budget makes them; pool down deletes each VM of the pool, a stopped one too, but one a job runs on", () => {
  const free = (k: number) => [
    jobLine({ event: "start", job: "pool-up", on: `${POOL}${k}`, made: true, type: "default" }),
    jobLine({ event: "end", job: "pool-up", on: `${POOL}${k}`, freed: true, type: "default" }),
  ]
  const starting = jobLine({
    event: "start",
    job: "pool-up",
    on: `${POOL}2`,
    made: true,
    type: "default",
    pid: process.pid,
  })
  writeLead({ "jobs.jsonl": [...free(3), starting].join("") })
  listVms([`${POOL}3`], [`${POOL}1`])
  const up = vm(["pool", "up", "4"])
  expect(up.status, up.output).toBe(0)
  expect([[...made()].sort(), ttls()]).toEqual([
    [`${POOL}4`, `${POOL}5`],
    [1_200, 1_200],
  ])
  const lastOn = (on: string) =>
    jobs()
      .filter((line) => line.on === on)
      .at(-1)
  expect([lastOn(`${POOL}4`), lastOn(`${POOL}5`)]).toEqual([
    expect.objectContaining({ event: "end", job: "pool-up", freed: true }),
    expect.objectContaining({ event: "end", job: "pool-up", freed: true }),
  ])
  listVms([`${POOL}3`, `${POOL}4`, `${POOL}5`], [`${POOL}1`])
  expect(vm(["pool", "up", "4"]).status).toBe(0)
  expect(made()).toHaveLength(2)

  writeFileSync(join(state, "limits"), overBudget)
  listVms([`${POOL}3`])
  const refused = vm(["pool", "up", "3"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("900 of 840")
  expect(made()).toHaveLength(2)
  expect(vm(["pool", "up", "3", "--over-budget"]).status).toBe(0)
  expect(made().slice(2)).toEqual([`${POOL}1`])
  expect(vm(["pool", "up", "1", "--type", "large", "--over-budget"]).status).toBe(0)
  expect(
    boatCalls()
      .filter((call) => call.startsWith("new "))
      .at(-1),
  ).toMatch(/^new .*--name pool-a-snapshot-large-1 .*--type large /u)

  listVms([`${POOL}1`, `${POOL}2`, `${POOL}3`, "land-gate-z"], [`${POOL}4`])
  const down = vm(["pool", "down"])
  expect(down.status, down.output).toBe(0)
  expect(deleted()).toEqual([`${POOL}1`, `${POOL}3`, `${POOL}4`])
}, 60_000)

test("with a pool up a --sign-in claude job, a job that runs a model, a batch job and a card each make a VM of their own and delete it, the profile's Claude token placed on the --sign-in job's and the card's alone, while a --secret job runs on the pool and leaves the secret it wrote to its TMPDIR and its output in no file of the VM, boat's log of its process among them; a pool VM whose clean or kill of its job fails is deleted and goes to no other job, and one whose job's results did not come home goes to no other job until the same command brings them home and gives it back", () => {
  pooled(2)
  const alone = [["land-gate-u", "--sign-in", "claude"], ["review-r"], ["batchlist-t"]]
  for (const [job = "", ...more] of alone) {
    const ran = vm(["job", job, "main", ...more, "--", "true"])
    expect(ran.status, ran.output).toBe(0)
  }
  frames("card-demo", PASSED, 0)
  expect(vm(["card", "demo"]).status).toBe(0)
  const names = [...alone.map(([job = ""]) => job), "card-demo"]
  expect([[...made().slice(0, 2)].sort(), made().slice(2)]).toEqual([
    [`${POOL}1`, `${POOL}2`],
    names,
  ])
  expect(deleted()).toEqual(names)
  const tokens = names.map((name) => join(state, name, "job", "claude", "token"))
  expect(tokens.map((file) => existsSync(file) && readFileSync(file, "utf8"))).toEqual([
    TOKEN,
    false,
    false,
    TOKEN,
  ])

  const value = `made-up-${process.pid}-value`
  const secret = vm(
    [
      ...["job", "land-gate-s", "main", "--secret", "PROBE_A", "--", "sh", "-c"],
      'printf %s "$PROBE_A" > "$TMPDIR/probe" && test -s "$TMPDIR/probe" && echo "$PROBE_A"',
    ],
    { PROBE_A: value },
  )
  expect(secret.status, secret.output).toBe(0)
  const on = jobs().at(-1)?.on ?? ""
  expect(jobs().at(-1)).toMatchObject({ job: "land-gate-s", on: expect.stringMatching(POOL) })
  expect(jobs().at(-1)?.freed).toBe(true)
  const holding = spawnSync("grep", ["-rlF", value, join(state, on)], { encoding: "utf8" })
  expect([holding.status, holding.stdout]).toEqual([1, ""])
  expect(made()).toHaveLength(2 + names.length)

  writeFileSync(join(state, "clean-fails"), "")
  expect(vm(["job", "land-gate-e", "main", "--", "true"]).status).toBe(0)
  const dirty = jobs().at(-1)?.on ?? ""
  expect([deleted().at(-1), jobs().at(-1)?.freed]).toEqual([dirty, undefined])
  rmSync(join(state, "clean-fails"))
  const other = dirty === `${POOL}1` ? `${POOL}2` : `${POOL}1`
  listVms([other])
  expect(vm(["job", "land-gate-f", "main", "--", "true"]).status).toBe(0)
  expect(jobs().at(-1)).toMatchObject({ job: "land-gate-f", on: other, freed: true })

  mkdirSync(join(state, "lose-out"), { recursive: true })
  writeFileSync(join(state, "lose-out", other), "")
  const results = join(scratch, "results")
  const home = [
    ...["job", "land-gate-g", "main", "--out", results, "--", "sh", "-c"],
    'echo brought > "$JOB_OUT/home.txt"',
  ]
  expect(vm(home).status).toBe(1)
  expect(vm(["job", "land-gate-h", "main", "--", "true"]).status).toBe(0)
  expect([made().at(-1), jobs().at(-1)?.on, jobs().at(-1)?.freed]).toEqual([dirty, dirty, true])
  rmSync(join(state, "lose-out", other))
  const again = vm(home)
  expect(again.status, again.output).toBe(0)
  expect(readFileSync(join(results, "home.txt"), "utf8")).toBe("brought\n")
  expect(made().at(-1)).toBe(dirty)
  expect(jobs().at(-1)).toMatchObject({ event: "end", job: "land-gate-g", on: other, freed: true })

  mkdirSync(join(state, "kill-fails"), { recursive: true })
  writeFileSync(join(state, "kill-fails", other), "")
  expect(vm(["job", "land-gate-k", "main", "--", "true"]).status).toBe(0)
  expect([deleted().at(-1), jobs().at(-1)?.on, jobs().at(-1)?.freed]).toEqual([
    other,
    other,
    undefined,
  ])
}, 60_000)

test("the review a fast landing starts carries the sign-in: run with the flags lanes.ts gives it and a hub profile, its VM holds Claude's file alone, and with a profile of login copies, its VM holds the profile's claude-token in job/claude/token and no other host's folder", async () => {
  const tip = git(["rev-parse", "main"])
  const config = loadConfig(root)
  const route = { fast: true, ui: undefined, shards: 1 }
  const logs = join(scratch, "logs")
  const plan = await lanes(config, landing(config).runner, root, logs, tip, tip, ["a.ts"], route)
  const review = plan.before.find((each) => each.lane === "review")
  if (review === undefined) throw new Error("a fast landing started no review")
  const key = `made-up-hub-key-${process.pid}`
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), key)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test"]))
  const hub = await startHub(folder)
  const placed = (): readonly string[] => {
    const ran = vm(["job", review.name, "main", ...review.options, "--", "true"])
    expect(ran.status, ran.output).toBe(0)
    return ["claude", "codex", "agy"].filter((host) =>
      existsSync(join(state, review.name, "job", host)),
    )
  }
  try {
    signIn(
      root,
      env,
      { hub: { transport: "tailscale", url: hub.url, tag: "tag:test" } },
      { "hub-key": key, "tailscale-auth-key": `made-up-auth-key-${process.pid}` },
    )
    fakeCommand("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"')
    fakeCommand("tailscale", "true")
    expect(placed()).toEqual(["claude"])
  } finally {
    hub.stop()
  }

  signIn(root, env, COPIES, { "claude-token": TOKEN })
  expect(placed()).toEqual(["claude"])
  expect(readFileSync(join(state, review.name, "job", "claude", "token"), "utf8")).toBe(TOKEN)
}, 60_000)

test("vm job --hub is refused as an unknown flag, and --sign-in with a host other than claude, codex or agy, each before its start line and any boat call", () => {
  for (const flags of [["--hub"], ["--sign-in", "grok"], ["--sign-in", "claude,"]]) {
    const ran = vm(["job", "land-gate-h", "main", ...flags, "--", "true"])
    expect(ran.status, ran.output).toBe(1)
  }
  expect(boatCalls()).toEqual([])
  expect(jobs()).toEqual([])
})

test("vm job --secret NAME is refused, before its start line and any boat call, when NAME is a variable a host's credential sets in its turn; a card job's credentials go up in one boat ssh that base64-decodes them, each landing in job/<host>/<file> on the VM byte for byte with mode 0600 and masked in the job's log here, and a job's --secret values go up in one such ssh and reach its command", () => {
  const taken = [
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_HOME",
    "AGY_LLM_GATEWAY_API_KEY",
  ]
  const refused = taken.map(
    (name) =>
      vm(["job", "land-gate-x", "main", "--secret", name, "--", "true"], {
        [name]: `made-up-${name.toLowerCase()}-${process.pid}`,
      }).status,
  )
  expect(refused).toEqual(taken.map(() => 1))
  expect([jobs(), boatCalls()]).toEqual([[], []])

  const credentials = [
    {
      host: "claude",
      file: "settings.json",
      value: `${JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.test",
          ANTHROPIC_AUTH_TOKEN: `made-up-claude-${process.pid}`,
        },
      })}\n`,
    },
    {
      host: "codex",
      file: "config.toml",
      value: `model_provider = "gateway"\n\n[model_providers.gateway]\nbase_url = "https://gateway.test/v1"\nexperimental_bearer_token = "made-up-codex-${process.pid}"\n`,
    },
  ]
  frames("card-demo", `${PASSED}${credentials[0]?.value}`, 0)
  const signedIn = spawnSync(process.execPath, ["run", SIGNED_IN, "demo"], {
    cwd: root,
    env,
    input: JSON.stringify(credentials),
    encoding: "utf8",
  })
  expect(signedIn.status, `${signedIn.stdout}${signedIn.stderr}`).toBe(0)
  const uploads = (on: string): readonly string[] =>
    boatCalls().filter((call) => call.startsWith(`ssh ${on} `) && call.includes("base64 -d"))
  expect(uploads("card-demo")).toHaveLength(1)
  expect(
    credentials.map(({ host, file }) => {
      const path = join(state, "card-demo", "job", host, file)
      return { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 }
    }),
  ).toEqual(credentials.map(({ value }) => ({ text: value, mode: 0o600 })))
  expect(readFileSync(join(lead, "logs", "vm", "card-demo.log"), "utf8")).not.toContain(
    `made-up-claude-${process.pid}`,
  )

  const probes = { PROBE_A: `made-up-a-${process.pid}`, PROBE_B: `made-up-b-${process.pid}` }
  const both = vm(
    [
      ...["job", "land-gate-p", "main", "--secret", "PROBE_A", "--secret", "PROBE_B"],
      ...["--", "sh", "-c", 'test "$PROBE_A" = "$0" && test "$PROBE_B" = "$1"'],
      probes.PROBE_A,
      probes.PROBE_B,
    ],
    probes,
  )
  expect(both.status, both.output).toBe(0)
  expect(jobs().at(-1)).toMatchObject({ job: "land-gate-p", on: expect.stringMatching(POOL) })
  expect(uploads(jobs().at(-1)?.on ?? "")).toHaveLength(1)
}, 60_000)

const keysHeld = (): readonly string[] =>
  existsSync(join(state, "keys"))
    ? readFileSync(join(state, "keys"), "utf8").split("\n").filter(Boolean)
    : []

const newFlags = (): readonly Record<string, unknown>[] =>
  boatCalls()
    .filter((call) => call.startsWith("new "))
    .map((call) => ({
      name: /--name (\S+)/u.exec(call)?.[1],
      environment: /--environment (\S+)/u.exec(call)?.[1],
      noEnv: call.split(" ").includes("--no-env"),
    }))

test("with made-up provider keys in the caller's environment, a snapshot, a pool job and a card job end 0 with no boat call's environment holding any of them, each VM made with --no-env and the config's environment", () => {
  const keys = Object.fromEntries(
    ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY"].map(
      (name) => [name, `made-up-${name.toLowerCase()}-${process.pid}`],
    ),
  )
  writeFileSync(join(root, "setup.sh"), "exit 0\n")
  const snapshot = vm(["snapshot"], keys)
  expect(snapshot.status, snapshot.output).toBe(0)
  const job = vm(["job", "land-gate-a", "main", "--", "true"], keys)
  expect(job.status, job.output).toBe(0)
  frames("card-demo", PASSED, 0)
  const card = vm(["card", "demo"], keys)
  expect(card.status, card.output).toBe(0)
  expect(keysHeld()).toEqual([])
  expect(newFlags()).toEqual(
    ["a-snapshot-build", `${POOL}1`, "card-demo"].map((name) => ({
      name,
      environment: "jobs",
      noEnv: true,
    })),
  )
}, 60_000)

test("a VM boat made shared is deleted before any ssh to it, and a pool job, pool up and the snapshot fail with exit 1 naming the visibility, the job with its end line and pool up with each VM's, none given to the pool", () => {
  writeFileSync(join(state, "shared"), "")
  writeFileSync(join(root, "setup.sh"), "exit 0\n")
  const ran = [
    vm(["job", "land-gate-a", "main", "--", "true"]),
    vm(["pool", "up", "2"]),
    vm(["snapshot"]),
  ]
  expect(ran.map(({ status, output }) => [status, output.includes("shared")])).toEqual(
    ran.map(() => [1, true]),
  )
  expect([...deleted()].sort()).toEqual([...made()].sort())
  expect(boatCalls().filter((call) => /^(?:ssh|exec|extend) /u.test(call))).toEqual([])
  const lines = (job: string) =>
    jobs()
      .filter((line) => line.job === job)
      .map(({ event, on, exit, freed }) => [event, on, exit ?? null, freed ?? null])
  expect([lines("land-gate-a"), lines("pool-up")]).toEqual([
    [
      ["start", `${POOL}1`, null, null],
      ["end", `${POOL}1`, 1, null],
    ],
    [
      ["start", `${POOL}1`, null, null],
      ["start", `${POOL}2`, null, null],
      ["end", `${POOL}1`, 1, null],
      ["end", `${POOL}2`, 1, null],
    ],
  ])
}, 60_000)

test("a pool job waits while each VM of its pool runs a job, whatever the start budget, which ps lists by the job on it; with that job's vm dead it makes a replacement pool VM, refused with the gate's code past the start budget; it takes the VM once given back, keeps one made 7 hours ago, and deletes one made over 24 hours ago instead of giving it back", async () => {
  writeFileSync(join(state, "limits"), overBudget)
  cpSync(join(state, "vm"), join(state, `${POOL}1`), { recursive: true })
  listVms([`${POOL}1`])
  const held = { job: "land-gate-x", on: `${POOL}1`, pid: process.pid, type: "default" }
  const seven = new Date(Date.now() - 7 * 3_600_000).toISOString()
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString()
  writeLead({
    "limits.json": JSON.stringify({ poolMax: 1 }),
    "jobs.jsonl": jobLine({ event: "start", at: old, made: true, ...held, pid: deadPid() }),
  })
  const orphaned = vmWatched(["job", "land-gate-w", "main", "--", "true"])
  const exit: { code?: number | null } = {}
  void orphaned.exited.then((code) => {
    exit.code = code
  })
  await waitFor(() => "code" in exit || orphaned.output().includes("waiting"), "the job's end")
  expect(exit.code, orphaned.output()).toBe(GATE_EXIT)
  writeFileSync(join(state, "limits"), UNDER_BUDGET)
  writeLead({
    "limits.json": JSON.stringify({ poolMax: 1 }),
    "jobs.jsonl": jobLine({ event: "start", at: seven, made: true, ...held }),
  })
  const waiting = vmWatched(["job", "land-gate-y", "main", "--", "true"])
  await waitFor(() => waiting.output().includes("waiting"), "the job's wait for the pool")
  const ps = JSON.parse(vm(["ps", "--json"]).output.trim().split("\n").at(-1) ?? "{}")
  expect(ps.jobs).toEqual([
    expect.objectContaining({ name: "land-gate-x", vm: `${POOL}1`, holder: process.pid }),
  ])
  appendFileSync(join(lead, "jobs.jsonl"), jobLine({ event: "end", exit: 0, freed: true, ...held }))
  expect(await waiting.exited).toBe(0)
  expect(made()).toEqual([])
  expect(deleted()).toEqual([])
  expect(jobs().at(-1)).toMatchObject({
    event: "end",
    job: "land-gate-y",
    on: `${POOL}1`,
    freed: true,
  })

  writeLead({
    "limits.json": JSON.stringify({ poolMax: 1 }),
    "jobs.jsonl": [
      jobLine({ event: "start", at: old, made: true, ...held }),
      jobLine({ event: "end", exit: 0, freed: true, ...held }),
    ].join(""),
  })
  expect(vm(["job", "land-gate-z", "main", "--", "true"]).status).toBe(0)
  expect(deleted()).toEqual([`${POOL}1`])
  expect(jobs().at(-1)).toMatchObject({ event: "end", job: "land-gate-z", on: `${POOL}1` })
  expect(jobs().at(-1)?.freed).toBeUndefined()
}, 60_000)

test("a pool job takes the VM of its type given back most recently, never one made before the snapshot, stopped, within a minute of its 1200s idle end or not given back, and none when no VM is free", () => {
  const boat = loadConfig(root).runners.boat
  if (boat === undefined) throw new Error("the scratch config sets no boat")
  const name = (k: number, type = "default") => `${poolOf(boat, type)}-${k}`
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const given = (on: string, minutes: number, end: Partial<JobLine> = { freed: true }) => [
    {
      at: ago(on.endsWith("-5") ? 40 : 30),
      event: "start",
      job: on,
      type: "default",
      pid: 1,
      on,
      made: true,
    },
    { at: ago(minutes), event: "end", job: on, type: "default", pid: 1, on, ...end },
  ]
  const lines = [
    ...given(name(1), 1, { kept: true }),
    ...given(name(3), 15),
    ...given(name(4), 19.5),
    ...given(name(5), 0.5),
    ...given(name(6), 0.4),
    ...given(name(7), 1),
    ...given(name(1, "large"), 0.3),
  ] as JobLine[]
  const snapshot = new Date(Date.now() - 35 * 60_000)
  const listing = (...ks: number[]) => [
    ...ks.map((k) => ({ id: `bx-${k}`, name: name(k), state: k === 6 ? "stopped" : "idle" })),
    { id: "bx-large", name: name(1, "large"), state: "idle" },
  ]
  const took = (...ks: number[]) => take(boat, lines, listing(...ks), "default", snapshot)
  expect(took(1, 3, 4, 5, 6, 7)).toMatchObject({ id: "bx-7", name: name(7) })
  expect(took(1, 3, 4, 5, 6)?.name).toBe(name(3))
  expect(took(1, 4, 5, 6)).toBeUndefined()
}, 60_000)

test("vm delete <prefix>, a landing's exit cleanup, deletes the VMs it names and each pool VM a job it names holds, never one given back", () => {
  listVms([`${POOL}1`, `${POOL}2`, "land-gate-z", "card-other"])
  const on = (k: number) => ({ on: `${POOL}${k}`, type: "default" })
  writeLead({
    "jobs.jsonl": [
      jobLine({ event: "start", job: "land-gate-x", made: true, ...on(1) }),
      jobLine({ event: "start", job: "land-gate-y", made: true, ...on(2) }),
      jobLine({ event: "end", job: "land-gate-y", freed: true, ...on(2) }),
    ].join(""),
  })
  const ran = vm(["delete", "land-gate"])
  expect(ran.status, ran.output).toBe(0)
  expect(deleted()).toEqual([`${POOL}1`, "land-gate-z"])
}, 60_000)

test("the second of two simultaneous claims of one card is refused and makes no VM (card-job.ts)", async () => {
  frames("card-demo", PASSED, 0)
  mkdirSync(join(state, "hold"), { recursive: true })
  writeFileSync(join(state, "hold", "card-demo"), "")
  const first = vmLater(["card", "demo"])
  const second = vmLater(["card", "demo"])
  const firstOut = await Promise.race([
    first.exited.then((code) => ({ code, other: second })),
    second.exited.then((code) => ({ code, other: first })),
  ])
  expect(firstOut.code).toBe(GATE_EXIT)
  rmSync(join(state, "hold", "card-demo"))
  expect(await firstOut.other.exited).toBe(0)
  expect(made()).toEqual(["card-demo"])
}, 60_000)

test("a card whose branch origin holds is refused before a VM is made", () => {
  frames("card-demo", PASSED, 0)
  git(["push", "--quiet", "origin", "main:refs/heads/card/demo"])
  const ran = vm(["card", "demo"])
  expect(ran.status, ran.output).toBe(GATE_EXIT)
  expect(ran.output).toContain("origin holds card/demo")
  expect(made()).toEqual([])
  expect(git(["branch", "--list", "card/demo"])).toBe("")
}, 60_000)

test("a card job with boat signed out exits with the gate's code before card/<id> exists, before its start line and before boat new, printing the next step health prints", () => {
  frames("card-demo", PASSED, 0)
  writeFileSync(join(state, "signed-out"), "")
  const ran = vm(["card", "demo"])
  expect(ran.status, ran.output).toBe(GATE_EXIT)
  expect(ran.output).toContain("next: boat onboard")
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  expect(jobs()).toEqual([])
  expect(made()).toEqual([])
  expect(boatCalls().filter((call) => /^(?:list|limits) /u.test(call))).toEqual([])
}, 60_000)

test("a sign-in secret whose file is open to others refuses a card job and a --sign-in job, and a boat limits that fails a card job and a pool job, each with the gate's code and the item's line before card/<id>, its start line and boat new; health --json lists both as missing items", () => {
  const profile = "gate-profile"
  writeLead({ "sign-in.json": JSON.stringify({ profile }) })
  const profiles = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  mkdirSync(profiles, { recursive: true })
  writeFileSync(join(profiles, `${profile}.json`), JSON.stringify({ logins: ["claude"] }))
  const set = spawnSync(process.execPath, ["run", PSTACK, "secret", "set", "claude-token"], {
    cwd: root,
    env,
    input: `made-up-claude-token-${process.pid}`,
    encoding: "utf8",
  })
  expect(set.status, `${set.stdout}${set.stderr}`).toBe(0)
  const token = join(env.XDG_CONFIG_HOME ?? "", "pstack", "secrets", profile, "claude-token")
  frames("card-demo", PASSED, 0)
  const refusedNaming = (line: string, ...commands: readonly (readonly string[])[]) => {
    for (const args of commands) {
      const ran = vm(args)
      expect(ran.status, ran.output).toBe(GATE_EXIT)
      expect(ran.output).toContain(line)
    }
  }

  chmodSync(token, 0o644)
  refusedNaming(
    `missing the VMs' sign-in: ${token} is open to others (mode 644); next: chmod 600 '${token}'`,
    ["card", "demo"],
    ["job", "land-gate-x", "main", "--sign-in", "claude", "--", "true"],
  )

  chmodSync(token, 0o600)
  writeFileSync(join(state, "limits-fails"), "")
  refusedNaming(
    "missing starts: boat limits --json, exit 1; next: boat limits --json",
    ["card", "demo"],
    ["job", "land-gate-y", "main", "--", "true"],
  )
  expect([git(["branch", "--list", "card/demo"]), jobs(), made()]).toEqual(["", [], []])

  chmodSync(token, 0o644)
  const ran = vm(["health", "--json"])
  const report = (() => {
    try {
      return JSON.parse(ran.output.trim().split("\n").at(-1) ?? "") as {
        readonly setup: readonly { readonly item: string; readonly ok: boolean }[]
      }
    } catch {
      throw new Error(`health printed no object: ${ran.output}`)
    }
  })()
  expect(ran.status).toBe(1)
  expect(
    ["the VMs' sign-in", "starts"].map((name) => report.setup.find(({ item }) => item === name)),
  ).toMatchObject([
    { item: "the VMs' sign-in", ok: false },
    { item: "starts", ok: false },
  ])
}, 60_000)

test("STOP refuses a card job, a batch's run job and a fast landing's review, naming it, and no lane's job", () => {
  frames("card-demo", PASSED, 0)
  const refusedBy = (files: Readonly<Record<string, string>>, reason: string) => {
    writeLead(files)
    const ran = vm(["card", "demo"])
    expect(ran.status, ran.output).toBe(GATE_EXIT)
    expect(ran.output).toContain(reason)
  }
  refusedBy({ STOP: "" }, "STOP is in")
  frames("batchrun-main-abc-1", "ran\n", 0)
  frames("review-abc", "ran\n", 0)
  frames("land-gate-z", "ran\n", 0)
  writeLead({ STOP: "", "limits.json": JSON.stringify({ poolMax: 0 }) })
  for (const job of ["batchrun-main-abc-1", "review-abc"]) {
    const run = vm(["job", job, "main", "--", "true"])
    expect(run.status, run.output).toBe(GATE_EXIT)
    expect(run.output).toContain("STOP is in")
  }
  const lane = vm(["job", "land-gate-z", "main", "--", "true"])
  expect(lane.status, lane.output).toBe(0)
  expect(made()).toEqual(["land-gate-z"])
}, 60_000)

test("a card job's start and end lines carry its card, builder and the dollars and window its output printed, and its exit 75 writes pause-until and no other file, which refuses a card job until it passes, while its exit 1 or 2 and a lane's exit 75 write none", () => {
  frames("card-demo", PASSED, 0)
  const passed = vm(["card", "demo", "--builder", "codex/gpt-6.1-sol"])
  expect(passed.status, passed.output).toBe(0)
  const [start, end] = jobs()
  expect(start).toMatchObject({ event: "start", job: "card-demo", card: "demo", type: "default" })
  expect(start?.builder).toBe("codex/gpt-6.1-sol")
  expect(end).toMatchObject({ event: "end", job: "card-demo", card: "demo", exit: 0, usd: 1.75 })
  expect(ttls()).toEqual([14_400])
  expect(start?.ttl).toBe(14_400)

  for (const exit of [1, 2]) {
    frames("card-demo", "== build: exit 1, $0.5, 2 turns\nREVIEW-VERDICT: CHANGES\n", exit)
    expect(vm(["card", "demo"]).status).toBe(exit)
    expect(existsSync(join(lead, "pause-until"))).toBe(false)
  }

  const reset = new Date(Date.now() + 3 * 3_600_000)
  reset.setUTCMilliseconds(0)
  frames(
    "card-demo",
    `== build: exit 1, 1200 input tokens (1000 cached), 300 output tokens, window 64%, resets ${reset.toISOString().replace(".000Z", "Z")}\nYou have hit your usage limit.\n`,
    75,
  )
  const files = readdirSync(lead)
  const limited = vm(["card", "demo", "--ttl", "3600"])
  expect(limited.status, limited.output).toBe(75)
  expect(ttls().at(-1)).toBe(5_400)
  expect(jobs().at(-1)).toMatchObject({
    event: "end",
    job: "card-demo",
    exit: 75,
    window: 64,
    resets: reset.toISOString(),
  })
  expect(readdirSync(lead).sort()).toEqual([...files, "pause-until"].sort())
  expect(readFileSync(join(lead, "pause-until"), "utf8").trim()).toBe(reset.toISOString())

  frames("card-demo", PASSED, 0)
  const paused = vm(["card", "demo"])
  expect(paused.status, paused.output).toBe(GATE_EXIT)
  expect(paused.output).toContain(reset.toISOString())
  writeFileSync(join(lead, "pause-until"), `${new Date(Date.now() - 60_000).toISOString()}\n`)
  const resumed = vm(["card", "demo"])
  expect(resumed.status, resumed.output).toBe(0)

  rmSync(join(lead, "pause-until"))
  writeLead({ "limits.json": JSON.stringify({ poolMax: 0 }) })
  frames("land-gate-z", "usage limit reached\n", 75)
  expect(vm(["job", "land-gate-z", "main", "--", "true"]).status).toBe(75)
  expect(existsSync(join(lead, "pause-until"))).toBe(false)
}, 60_000)

test("a pause-until that holds no time, cannot be read or is no regular file, a FIFO among them, is no pause: a card job and a fast landing's review start, and ps names the file malformed and holds no pause", () => {
  frames("card-demo", PASSED, 0)
  frames("review-abc", "ran\n", 0)
  listVms([])
  const noPause = (job: readonly string[]) => {
    const started = vm(job)
    expect(started.status, started.output).toBe(0)
    const json = vm(["ps", "--json"])
    expect(json.status, json.output).toBe(0)
    expect(JSON.parse(json.output.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
      pauseUntil: null,
    })
    const ps = vm(["ps"])
    expect(ps.status, ps.output).toBe(0)
    expect(ps.output).toContain("malformed")
  }
  for (const text of ["", "2099\n", "bad-time\n"]) {
    writeLead({ "pause-until": text })
    noPause(["card", "demo"])
  }
  rmSync(join(lead, "pause-until"))
  mkdirSync(join(lead, "pause-until"))
  noPause(["card", "demo"])
  noPause(["job", "review-abc", "main", "--", "true"])
  rmSync(join(lead, "pause-until"), { recursive: true })
  spawnSync("mkfifo", [join(lead, "pause-until")])
  noPause(["card", "demo"])
  expect(made()).toEqual([
    "card-demo",
    "card-demo",
    "card-demo",
    "card-demo",
    "review-abc",
    "card-demo",
  ])
}, 60_000)

const usdToday = (): unknown =>
  (
    JSON.parse(vm(["ps", "--json"]).output.trim().split("\n").at(-1) ?? "{}") as {
      usdToday?: unknown
    }
  ).usdToday

test("a card job run again on the VM kept with its work counts its dollars once, however often its results fail to come home: each end row holds its VM and the run's dollars so far", () => {
  frames("card-kept", PASSED, 0)
  mkdirSync(join(state, "lose-out"), { recursive: true })
  writeFileSync(join(state, "lose-out", "card-kept"), "")
  expect(vm(["card", "kept"]).status).toBe(1)
  listVms(["card-kept"])
  expect(vm(["card", "kept"]).status).toBe(1)
  rmSync(join(state, "lose-out", "card-kept"))
  const finished = vm(["card", "kept"])
  expect(finished.status, finished.output).toBe(0)
  expect(made()).toEqual(["card-kept"])
  const ends = jobs().filter((line) => line.event === "end")
  expect(ends.map((line) => [line.vm, line.usd, line.kept ?? false])).toEqual([
    ["card-kept", 1.75, true],
    ["card-kept", 1.75, true],
    ["card-kept", 1.75, false],
  ])
  expect(usdToday()).toBe(1.75)
}, 60_000)

test("a job's dollars count once however often vm attaches to its VM: after a lost connection and after its VM failed to delete", () => {
  listVms([])
  mkdirSync(join(state, "frames"), { recursive: true })
  const partial = "== review-1: exit 0, $1.25, 3 turns\n"
  writeFileSync(
    join(state, "frames", "review-x"),
    `${JSON.stringify({ type: "stdout", data: partial })}\n`,
  )
  const lost = vm(["job", "review-x", "main", "--", "true"])
  expect(lost.status, lost.output).toBe(1)
  expect(usdToday()).toBe(1.25)

  listVms(["review-x"])
  frames("review-x", `${partial}== review-2: exit 0, $0.5, 1 turns\n`, 0)
  mkdirSync(join(state, "keep-vm"), { recursive: true })
  writeFileSync(join(state, "keep-vm", "review-x"), "")
  const undeleted = vm(["job", "review-x", "main", "--", "true"])
  expect(undeleted.status, undeleted.output).toBe(0)
  expect(usdToday()).toBe(1.75)

  rmSync(join(state, "keep-vm", "review-x"))
  const again = vm(["job", "review-x", "main", "--", "true"])
  expect(again.status, again.output).toBe(0)
  expect(usdToday()).toBe(1.75)
  expect(made()).toEqual(["review-x"])
  expect(jobs().flatMap((line) => (line.event === "end" ? [line.vm] : []))).toEqual([
    "review-x",
    "review-x",
    "review-x",
  ])
}, 60_000)

test("the day's dollars are each run's largest end row, by its VM, on the UTC day of its latest end row by time", () => {
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 1000).toISOString()
  const todaysFirst = `${today}T00:00:01.000Z`
  const todaysFirstOffset = `${yesterday.slice(0, 10)}T19:00:01-05:00`
  const end = (vm: string, usd: number, more: Partial<JobLine> = {}) =>
    jobLine({ event: "end", job: "card-a", exit: 0, vm, usd, ...more })
  const sequences: readonly (readonly [string, readonly (readonly [string, number])[]])[] = [
    ["one run finishes", [[end("bx-1", 1.75), 1.75]]],
    [
      "its VM kept once, then it finishes",
      [
        [end("bx-1", 1.75, { kept: true }), 1.75],
        [end("bx-1", 1.75), 1.75],
      ],
    ],
    [
      "its VM kept twice, then it finishes",
      [
        [end("bx-1", 1.75, { kept: true }), 1.75],
        [end("bx-1", 1.75, { kept: true }), 1.75],
        [end("bx-1", 1.75), 1.75],
      ],
    ],
    [
      "two fresh runs of one name, yesterday and today",
      [
        [end("bx-1", 1.75, { at: yesterday }), 0],
        [end("bx-2", 2.5), 2.5],
      ],
    ],
    [
      "its VM kept yesterday, finished today",
      [
        [end("bx-1", 1.25, { at: yesterday, kept: true }), 0],
        [end("bx-1", 1.75), 1.75],
      ],
    ],
    ["its end row's time has an offset", [[end("bx-1", 2, { at: todaysFirstOffset }), 2]]],
    [
      "its later end row comes first in the file",
      [
        [end("bx-1", 2, { at: todaysFirst }), 2],
        [end("bx-1", 3, { at: yesterday }), 3],
      ],
    ],
    [
      "job A kept, job B starts and finishes, then A finishes",
      [
        [end("bx-1", 1.75, { kept: true }), 1.75],
        [jobLine({ event: "start", job: "card-b", pid: deadPid() }), 1.75],
        [jobLine({ event: "end", job: "card-b", exit: 0, vm: "bx-2", usd: 0.5 }), 2.25],
        [end("bx-1", 1.75), 2.25],
      ],
    ],
  ]
  for (const [sequence, steps] of sequences) {
    rmSync(lead, { recursive: true, force: true })
    for (const [row, usd] of steps) {
      mkdirSync(lead, { recursive: true })
      appendFileSync(join(lead, "jobs.jsonl"), row)
      expect([sequence, spentToday(readRows(lead), new Date()).cents / 100]).toEqual([
        sequence,
        usd,
      ])
    }
  }
})

test("the day's dollars of 50,000 runs are summed in one pass, well within the start gate's lock", () => {
  const at = new Date().toISOString()
  const rows = Array.from({ length: 50_000 }, (_, run) => ({
    at,
    event: "end",
    job: "card-a",
    type: "large",
    pid: 1,
    exit: 0,
    usd: 1,
    vm: `bx-${run}`,
  }))
  const started = performance.now()
  expect(spentToday(rows, new Date()).cents).toBe(5_000_000)
  expect(performance.now() - started).toBeLessThan(2_000)
}, 60_000)

test("a job that ends with a usage limit writes its pause under the start gate's lock before its end row, and keeps a longer pause written meanwhile with an offset, which the gate then holds", async () => {
  frames("card-demo", "usage limit reached\n", 75)
  mkdirSync(join(state, "hold"), { recursive: true })
  writeFileSync(join(state, "hold", "card-demo"), "")
  const running = vmLater(["card", "demo"])
  const ended = (event: JobLine["event"]) =>
    jobs().some((line) => line.event === event && line.job === "card-demo")
  await waitFor(() => ended("start"), "the card job's start")
  const startLock = join(root, ".git", "pstack", "start-lock")
  spawnSync("mkfifo", [startLock])
  rmSync(join(state, "hold", "card-demo"))
  let waiting: number | undefined
  await waitFor(() => {
    try {
      waiting = openSync(startLock, constants.O_WRONLY | constants.O_NONBLOCK)
      return true
    } catch {
      return false
    }
  }, "the card job reading the start lock")
  expect(ended("end")).toBe(false)
  expect(existsSync(join(lead, "pause-until"))).toBe(false)
  const later = new Date().toISOString().replace("Z", "-05:00")
  writeLead({ "pause-until": `${later}\n` })
  rmSync(startLock)
  closeSync(waiting ?? -1)
  expect(await running.exited).toBe(75)
  expect(Date.parse(readFileSync(join(lead, "pause-until"), "utf8").trim())).toBe(Date.parse(later))
  expect(spendRefusal(lead, new Date())).toContain(new Date(later).toISOString())
}, 60_000)

test("a dailyUsd the day's dollars reach refuses a card job, naming both, and no lane's job; unset, or reached only by dollars of the UTC day before or a row whose time is malformed, it refuses nothing", () => {
  frames("card-demo", PASSED, 0)
  frames("land-gate-z", "ran\n", 0)
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 1000).toISOString()
  writeLead({
    "limits.json": JSON.stringify({ dailyUsd: 5, poolMax: 0 }),
    "jobs.jsonl": [
      jobLine({ event: "end", job: "card-old", exit: 0, usd: 4 }),
      jobLine({ event: "end", job: "card-older", exit: 0, usd: 2.5 }),
    ].join(""),
  })
  const refused = vm(["card", "demo"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("$6.50")
  expect(refused.output).toContain("$5")
  const lane = vm(["job", "land-gate-z", "main", "--", "true"])
  expect(lane.status, lane.output).toBe(0)
  expect(made()).toEqual(["land-gate-z"])

  writeLead({
    "limits.json": JSON.stringify({ dailyUsd: 0.8 }),
    "jobs.jsonl": [
      jobLine({ event: "end", job: "card-old", exit: 0, usd: 0.1 }),
      jobLine({ event: "end", job: "card-older", exit: 0, usd: 0.7 }),
    ].join(""),
  })
  const atTheCap = vm(["card", "demo"])
  expect(atTheCap.status, atTheCap.output).toBe(GATE_EXIT)
  expect(atTheCap.output).toContain("$0.80")
  const ps = vm(["ps", "--json"])
  expect(JSON.parse(ps.output.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
    usdToday: 0.8,
    dailyUsd: 0.8,
  })

  writeLead({
    "jobs.jsonl": [
      jobLine({ at: yesterday, event: "end", job: "card-old", exit: 0, usd: 6 }),
      jobLine({ at: `${today}invalid`, event: "end", job: "card-odd", exit: 0, usd: 5 }),
    ].join(""),
  })
  const yesterdays = vm(["card", "demo"])
  expect(yesterdays.status, yesterdays.output).toBe(0)

  rmSync(join(lead, "limits.json"))
  writeLead({ "jobs.jsonl": jobLine({ event: "end", job: "card-old", exit: 0, usd: 60 }) })
  const unset = vm(["card", "demo"])
  expect(unset.status, unset.output).toBe(0)
  expect(made()).toEqual(["land-gate-z", "card-demo", "card-demo"])
}, 60_000)

test("with dailyUsd unset the spend check reads no jobs log: one it cannot read refuses nothing", () => {
  mkdirSync(join(lead, "jobs.jsonl"), { recursive: true })
  expect(spendRefusal(lead, new Date())).toBeUndefined()
})

test("the day's dollars meet dailyUsd in whole cents rounded half up from their decimals: $0.145 reaches $0.15 and $1.005 reaches $1.01", () => {
  for (const [dailyUsd, usd] of [
    [0.15, 0.145],
    [1.01, 1.005],
  ] as const) {
    writeLead({
      "limits.json": JSON.stringify({ dailyUsd }),
      "jobs.jsonl": jobLine({ event: "end", job: "card-a", exit: 0, usd }),
    })
    expect(spendRefusal(lead, new Date())).not.toBeUndefined()
  }
})

test("an end row whose time is malformed still ends its job: the card starts again, as on main", () => {
  frames("card-demo", PASSED, 0)
  writeLead({
    "jobs.jsonl": [
      jobLine({ event: "start", job: "card-demo", pid: process.pid }),
      jobLine({ at: "bad-time", event: "end", job: "card-demo", exit: 0 }),
    ].join(""),
  })
  const started = vm(["card", "demo"])
  expect(started.status, started.output).toBe(0)
  expect(made()).toEqual(["card-demo"])
}, 60_000)

test("limits.json with a key it does not know, a dailyUsd under a cent, finer than one or over a million dollars refuses a card job before a VM is made", () => {
  frames("card-demo", PASSED, 0)
  for (const limits of [
    { dailyUsd: 5, windowPercent: 70 },
    { dailyUsd: 0.004 },
    { dailyUsd: 0 },
    { dailyUsd: 1.005 },
    { dailyUsd: 1_000_001 },
    { poolMax: -1 },
  ]) {
    writeLead({ "limits.json": JSON.stringify(limits) })
    const ran = vm(["card", "demo"])
    expect(ran.status, ran.output).toBe(1)
    expect(ran.output).toContain("holds no limits")
  }
  expect(made()).toEqual([])
}, 60_000)

test("ps --json holds usdToday, the sum of the dollars of today's end lines, and the pause while it holds; ps counts each end row whose dollars or time it cannot read, dollars over a million among them", () => {
  const until = new Date(Date.now() + 3_600_000).toISOString()
  writeLead({
    "pause-until": `${until}\n`,
    "jobs.jsonl": [
      jobLine({ event: "start", job: "card-a", pid: deadPid() }),
      jobLine({ event: "end", job: "card-a", exit: 0, usd: 1.25 }),
      jobLine({ event: "end", job: "batchrun-x-1", exit: 0, usd: 0.5 }),
      jobLine({ event: "end", job: "land-gate-x", exit: 0 }),
      jobLine({
        at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        event: "end",
        job: "card-b",
        exit: 0,
        usd: 9,
      }),
      jobLine({
        at: `${new Date().toISOString().slice(0, 10)}invalid`,
        event: "end",
        job: "card-c",
        exit: 0,
        usd: 5,
      }),
      jobLine({ event: "end", job: "card-d", exit: 0, usd: -1 }),
      jobLine({ event: "end", job: "card-e", exit: 0 }).replace("{", '{"usd":"1",'),
      jobLine({ event: "end", job: "card-f", exit: 0 }).replace("{", '{"usd":1e400,'),
      jobLine({ event: "end", job: "card-g", exit: 0, usd: 3 }).replace('"at":"', '"at":1,"was":"'),
      jobLine({ event: "end", job: "card-h", exit: 0, usd: 1_000_001 }),
    ].join(""),
  })
  listVms([])
  const ps = vm(["ps", "--json"])
  expect(ps.status, ps.output).toBe(0)
  expect(JSON.parse(ps.output.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
    usdToday: 1.75,
    dailyUsd: null,
    pauseUntil: until,
  })
  const text = vm(["ps"])
  expect(text.status, text.output).toBe(0)
  expect(text.output).toContain("6 unreadable")
}, 60_000)

test("vm cost counts the last 24 hours' jobs, VMs made and hours by kind from jobs.jsonl, today's dollars from boat's wallet, and the hours of boat's VM time no job explains", () => {
  const now = Date.now()
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString()
  writeLead({
    "jobs.jsonl": [
      jobLine({ at: ago(30), event: "start", job: "land-gate-old" }),
      jobLine({ at: ago(29), event: "end", job: "land-gate-old", exit: 0 }),
      jobLine({ at: ago(3), event: "start", job: "land-gate-a", made: true }),
      jobLine({ at: ago(2.5), event: "end", job: "land-gate-a", exit: 0 }),
      jobLine({ at: ago(2), event: "start", job: "land-gate-b", made: false }),
      jobLine({ at: ago(1), event: "end", job: "land-gate-b", exit: 0 }),
      jobLine({ at: ago(2), event: "start", job: "card-x" }),
      jobLine({ at: ago(0), event: "end", job: "card-x", exit: 0 }),
    ].join(""),
  })
  const usage = { ...JSON.parse(UNDER_BUDGET), last24hUsageSeconds: 6 * 3_600 }
  writeFileSync(join(state, "limits"), JSON.stringify(usage))
  const day = { machineDollars: 1.25, startDollars: 3.5, starts: 100 }
  const today = { day: new Date().toISOString().slice(0, 10), ...day }
  writeFileSync(join(state, "wallet"), JSON.stringify({ status: { spending: { days: [today] } } }))
  const ran = vm(["cost", "--json"])
  expect(ran.status, ran.output).toBe(0)
  const cost = JSON.parse(ran.output.trim().split("\n").at(-1) ?? "{}")
  expect(cost).toMatchObject({
    kinds: { land: { jobs: 2, made: 1, hours: 1.5 }, card: { jobs: 1, made: 1, hours: 2 } },
    today: day,
    unexplained: 2.5,
  })
  expect(Object.keys(cost.kinds)).toEqual(["land", "card"])
}, 60_000)

test("ps lists a running job and its holder; stop-all deletes the VMs of jobs that run a model and writes STOP (vm-ops.ts)", () => {
  listVms(["card-live", "card-ended", "land-gate-x", "card-unknown", "batchrun-main-abc-1"])
  writeLead({
    "jobs.jsonl": [
      jobLine({ event: "start", job: "card-live", card: "live", pid: process.pid, ttl: 3600 }),
      jobLine({ event: "start", job: "card-ended", card: "ended", pid: deadPid(), ttl: 3600 }),
    ].join(""),
  })

  const ps = vm(["ps", "--json"])
  expect(ps.status, ps.output).toBe(0)
  const listed = JSON.parse(ps.output.trim().split("\n").at(-1) ?? "{}") as {
    jobs: { name: string; holder?: number; counted: boolean }[]
    counted: number
  }
  expect(listed.jobs.find((job) => job.name === "card-live")).toMatchObject({
    holder: process.pid,
    counted: true,
  })
  expect(listed.jobs.map((job) => job.name)).not.toContain("land-gate-x")

  const stopped = vm(["stop-all"])
  expect(stopped.status, stopped.output).toBe(0)
  expect(existsSync(join(lead, "STOP"))).toBe(true)
  expect([...deleted()].sort()).toEqual([
    "batchrun-main-abc-1",
    "card-ended",
    "card-live",
    "card-unknown",
  ])
}, 60_000)

test("a batch's list and run jobs, a pool apart in the config, wait under maxBatchVms, never under maxMachineVms: a full batch pool holds no landing, and a full machinery pool holds no batch job", async () => {
  writeLead({ "limits.json": JSON.stringify({ maxMachineVms: 1, maxBatchVms: 2, poolMax: 0 }) })
  mkdirSync(join(state, "hold"), { recursive: true })
  const batch = ["batchlist-t", "batchrun-x-1"]
  for (const name of [...batch, "batchrun-x-2", "land-gate-d", "land-public-e"]) {
    frames(name, "ran\n", 0)
  }
  for (const name of [...batch, "land-gate-d"]) writeFileSync(join(state, "hold", name), "")
  const running = batch.map((name) => vmLater(["job", name, "main", "--", "true"]))
  const started = (name: string) =>
    jobs().some((line) => line.event === "start" && line.job === name)
  await waitFor(() => batch.every(started), "the batch pool's two jobs")

  const third = vmWatched(["job", "batchrun-x-2", "main", "--", "true"])
  await waitFor(() => third.output().includes("waiting"), "the third batch job's wait")
  const gate = vmLater(["job", "land-gate-d", "main", "--", "true"])
  await waitFor(() => started("land-gate-d"), "the landing's gate")
  expect(started("batchrun-x-2")).toBe(false)
  const ps = vm(["ps", "--json"])
  expect(JSON.parse(ps.output.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
    machinery: 1,
    maxMachineVms: 1,
    batch: 2,
    maxBatchVms: 2,
  })

  const publicLane = vmWatched(["job", "land-public-e", "main", "--", "true"])
  await waitFor(() => publicLane.output().includes("waiting"), "the public lane's wait")

  rmSync(join(state, "hold", "land-gate-d"))
  expect(await gate.exited).toBe(0)
  expect(await publicLane.exited).toBe(0)
  for (const name of batch) rmSync(join(state, "hold", name))
  for (const job of running) expect(await job.exited).toBe(0)
  expect(await third.exited).toBe(0)
}, 60_000)

test("with maxMachineVms 2 and two machinery jobs running, a third waits and starts once one ends, ps counts them against the ceiling, and a counted card job is not held", async () => {
  writeLead({ "limits.json": JSON.stringify({ maxMachineVms: 2, poolMax: 0 }) })
  mkdirSync(join(state, "hold"), { recursive: true })
  for (const name of ["land-gate-a", "pages-tabs-b", "land-public-c"]) frames(name, "ran\n", 0)
  for (const name of ["land-gate-a", "pages-tabs-b"]) writeFileSync(join(state, "hold", name), "")
  const first = vmLater(["job", "land-gate-a", "main", "--", "true"])
  const second = vmLater(["job", "pages-tabs-b", "main", "--", "true"])
  const started = (name: string) =>
    jobs().some((line) => line.event === "start" && line.job === name)
  await waitFor(() => started("land-gate-a") && started("pages-tabs-b"), "two machinery jobs")

  const third = vmWatched(["job", "land-public-c", "main", "--", "true"])
  await waitFor(() => third.output().includes("waiting"), "the third job's wait")
  expect(made()).not.toContain("land-public-c")
  expect(started("land-public-c")).toBe(false)
  const ps = vm(["ps", "--json"])
  expect(ps.status, ps.output).toBe(0)
  expect(JSON.parse(ps.output.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
    machinery: 2,
    maxMachineVms: 2,
  })

  frames("card-demo", PASSED, 0)
  const card = vm(["card", "demo"])
  expect(card.status, card.output).toBe(0)
  expect(made()).toContain("card-demo")
  expect(made()).not.toContain("land-public-c")

  rmSync(join(state, "hold", "land-gate-a"))
  expect(await first.exited).toBe(0)
  expect(await third.exited).toBe(0)
  const order = jobs().map((line) => `${line.event} ${line.job}`)
  expect(order.indexOf("start land-public-c")).toBeGreaterThan(order.indexOf("end land-gate-a"))
  rmSync(join(state, "hold", "pages-tabs-b"))
  expect(await second.exited).toBe(0)
}, 60_000)

test("a SIGTERM deletes the VM its vm made, writes the job's end line and exits 130", async () => {
  frames("card-demo", PASSED, 0)
  mkdirSync(join(state, "hold"), { recursive: true })
  writeFileSync(join(state, "hold", "card-demo"), "")
  const running = vmLater(["card", "demo"])
  await waitFor(() => existsSync(join(state, "commands")), "the job's start")
  running.kill("SIGTERM")
  expect(await running.exited).toBe(130)
  expect(deleted()).toEqual(["card-demo"])
  expect(jobs().at(-1)).toMatchObject({ event: "end", job: "card-demo", exit: 130 })
}, 60_000)
