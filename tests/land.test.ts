import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { loadConfig } from "../src/config"
import { integrate } from "../src/integrate"
import { recordRedGate, repairOf } from "../src/repairs"

const ADAPTER = resolve(import.meta.dir, "adapter.ts")

const CONFIG = `export default {
  gate: {
    command: () => ["sh", "lanes/gate.sh"],
    shards: 1,
    tests: (path) => path.startsWith("tests/"),
    times: "pstack/times.json",
    covers: (test, path) => path.startsWith(test.replace(/^tests\\/(.+)\\.test\\.ts$/u, "$1/")),
  },
  affected: { list: () => ["true"], run: () => ["true"] },
  lanes: [{ name: "web", command: ["sh", "lanes/web.sh"], paths: /^web\\//u }],
  checks: [{ commands: ["sh lanes/check.sh unformatted", "sh lanes/check.sh untyped"] }],
  docs: { paths: /\\.md$/u, except: /^lanes\\//u, checked: () => ["false"] },
  small: { aside: /^tests\\//u, areas: /^lanes\\/[^/]+\\//u },
  risks: [],
  leakCheck: ({ revisions }) => ["true", ...revisions],
  knownFailures: "FAILURES.md",
  card: { runner: "local", checks: [], rules: "", guides: "" },
  runners: {},
}
`

const GATE = `"$BUN" test --reporter=junit --reporter-outfile="$OUT/gate.junit.xml" ./tests && exit 0
"$BUN" test --reporter=junit --reporter-outfile="$OUT/gate.rerun.junit.xml" ./tests
`

const CHECK = `[ -e "$LANES/$1" ] || exit 0
for step in 1 2 3 4 5 6; do echo "step $step"; done
echo "page.ts(1,2): error TS1: $1"
exit 1
`

const WEB = `"$BUN" test --reporter=junit --reporter-outfile="$OUT/web.junit.xml" ./web
`

const scenario = (name: string, body: string) => `import { expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const lanes = process.env.LANES ?? ""
test(${JSON.stringify(name)}, () => {
${body}
})
`

const FLAKY = scenario(
  "the page renders",
  `  const once = existsSync(join(lanes, "flaky")) && !existsSync(join(lanes, "flaked"))
  if (once) writeFileSync(join(lanes, "flaked"), "")
  expect(once).toBe(false)`,
)

const RED = scenario("b adds", `  expect(existsSync(join(lanes, "red"))).toBe(false)`)

let scratch: string
let root: string
let origin: string
let state: string
let lanes: string
let env: Record<string, string>

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "land ")))
  root = join(scratch, "the core")
  origin = join(scratch, "the origin.git")
  state = join(scratch, "runner")
  lanes = join(scratch, "lanes")
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !entry[0].startsWith("GIT_") &&
      !["CLAUDECODE", "AI_AGENT"].includes(entry[0]),
  )
  for (const dir of [state, lanes, join(scratch, "home"), root]) mkdirSync(dir, { recursive: true })
  env = {
    ...Object.fromEntries(inherited),
    HOME: join(scratch, "home"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ADAPTER_STATE: state,
    RUNNER_STATE: state,
    LANES: lanes,
    BUN: process.execPath,
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  commit(
    {
      "service.md": "# A service\n",
      "pstack.config.ts": CONFIG,
      "lanes/gate.sh": GATE,
      "lanes/web.sh": WEB,
      "lanes/check.sh": CHECK,
      "tests/web.test.ts": FLAKY,
      "tests/b.test.ts": RED,
      "web/page.ts": "export const page = 1\n",
      "web/page.test.ts": scenario(
        "the page",
        `  expect(existsSync(join(lanes, "web red"))).toBe(false)`,
      ),
      "b/add.ts": "export const add = 1\n",
    },
    "start the service",
  )
  git(["remote", "add", "origin", origin])
  git(["push", "--quiet", "origin", "main"])
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function git(args: readonly string[], cwd = root): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

function write(files: Readonly<Record<string, string>>, cwd = root): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
}

function commit(files: Readonly<Record<string, string>>, message: string, cwd = root): string {
  write(files, cwd)
  git(["add", "-A"], cwd)
  git(["commit", "--quiet", "-m", message], cwd)
  return git(["rev-parse", "HEAD"], cwd)
}

function card(id: string, files: Readonly<Record<string, string>>): string {
  const exists = spawnSync("git", ["rev-parse", "--verify", "--quiet", `card/${id}`], {
    cwd: root,
    env,
  })
  git(["checkout", "--quiet", ...(exists.status === 0 ? [] : ["-b"]), `card/${id}`])
  const tip = commit(files, `feat: the work of ${id}\n\nCard: ${id}`)
  git(["checkout", "--quiet", "main"])
  git(["notes", "--ref=refs/notes/review", "add", "-f", "-m", "PASS 2026-12-16 a reviewer", tip])
  return tip
}

function mainMoves(files: Readonly<Record<string, string>>): string {
  const moved = commit(files, "docs: main moves")
  git(["push", "--quiet", "origin", "main"])
  return moved
}

interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly output: string
  readonly jobs: readonly string[]
}

function land(...args: readonly string[]): Ran {
  rmSync(join(state, "calls"), { force: true })
  const result = spawnSync(process.execPath, [ADAPTER, "land", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return {
    status: result.status,
    stdout: result.stdout,
    output: `${result.stdout}${result.stderr}`,
    jobs: lines(join(state, "calls")).flatMap((call) => /^job (\S+)/u.exec(call)?.[1] ?? []),
  }
}

const lines = (file: string): readonly string[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
    : []

const records = (name: string): readonly Record<string, unknown>[] =>
  lines(join(root, ".git", "pstack", name)).map((line) => JSON.parse(line))

const lastLine = (ran: Ran): string => ran.stdout.trimEnd().split("\n").at(-1) ?? ""

const remoteMain = () => git(["rev-parse", "main"], origin)

const parents = (commit: string): readonly string[] =>
  git(["rev-list", "--parents", "-n", "1", commit]).split(" ").slice(1)

const lanesAt = (commit: string) =>
  records("gates.jsonl")
    .filter((line) => line.commit === commit)
    .map(({ lane, passed }) => ({ lane, passed }))
    .sort((one, other) => String(one.lane).localeCompare(String(other.lane)))

test("a batch of two reviewed cards lands from main as one merge of each; its red gate names the card its failing test covers and none a flake covers, a lane that passed at its paths is not run again, and a test that fails and then passes its rerun is a flake line", () => {
  const before = remoteMain()
  const a = card("a", { "web/page.ts": "export const page = 2\n" })
  const b = card("b", { "b/add.ts": "export const add = 2\n" })
  write({ red: "", flaky: "" }, lanes)

  const red = land("--batch", "a", "b")
  expect(red.status, red.output).toBe(1)
  expect(lastLine(red)).toMatch(
    /^== \S+ STOPPED integration\/land-\S+ gate failures 1, first: b adds, cards: b$/u,
  )
  expect(red.jobs.map((job) => job.replace(/-\w{10}$/u, "")).sort()).toEqual([
    "land-checks",
    "land-gate",
    "land-web",
  ])
  expect(remoteMain()).toBe(before)
  const integrated = git(["for-each-ref", "--format=%(objectname)", "refs/heads/integration/"])
  expect(lanesAt(integrated)).toEqual([
    { lane: "gate", passed: false },
    { lane: "web", passed: true },
  ])

  rmSync(join(lanes, "red"))
  rmSync(join(lanes, "flaked"))
  const landed = land("--batch", "a", "b")
  expect(landed.status, landed.output).toBe(0)
  const tip = remoteMain()
  expect(lastLine(landed)).toMatch(
    new RegExp(`^== \\S+ LANDED integration/land-\\S+ main=${tip}$`, "u"),
  )
  expect(landed.jobs.map((job) => job.replace(/-\w{10}$/u, "")).sort()).toEqual([
    "land-checks",
    "land-gate",
  ])
  const [merged = "", second = ""] = parents(tip)
  expect(second).toBe(b)
  expect(parents(merged)).toEqual([before, a])
  expect(lanesAt(tip)).toEqual([
    { lane: "gate", passed: true },
    { lane: "web", passed: true },
  ])
  expect(
    records("flakes.jsonl").map(({ commit, lane, file, test }) => ({ commit, lane, file, test })),
  ).toEqual(
    [integrated, tip].map((commit) => ({
      commit,
      lane: "gate",
      file: "tests/web.test.ts",
      test: "the page renders",
    })),
  )
  expect(
    Object.keys(
      JSON.parse(readFileSync(join(root, ".git", "pstack", "times.json"), "utf8")),
    ).sort(),
  ).toEqual(["tests/b.test.ts", "tests/web.test.ts"])
  expect(lines(join(state, "landed"))).toEqual([tip])
}, 120_000)

const failures = () => JSON.parse(readFileSync(FAILURES(), "utf8")).failures

const FAILURES = () => join(root, ".git", "pstack", "logs", "land", "failures.json")

test("a batch whose gate and web lane fail for different reasons runs both to their end and lists each failed test once, with its lane, file, error and the cards it covers, in failures.json, which the next landing's pass removes", () => {
  const before = remoteMain()
  card("a", { "web/page.ts": "export const page = 2\n" })
  card("b", { "b/add.ts": "export const add = 2\n" })
  write({ red: "", "web red": "" }, lanes)

  const red = land("--batch", "a", "b")
  expect(red.status, red.output).toBe(1)
  expect(lastLine(red)).toMatch(
    /^== \S+ STOPPED integration\/land-\S+ gate failures 1, first: b adds, cards: b; web failures 1, first: the page, cards: none$/u,
  )
  const error = expect.stringMatching(/^error: expect\(received\)\.toBe\(expected\)/u)
  expect(failures()).toEqual([
    expect.objectContaining({
      ...{ lane: "gate", file: "tests/b.test.ts", test: "b adds", error, cards: ["b"] },
    }),
    expect.objectContaining({
      ...{ lane: "web", file: "web/page.test.ts", test: "the page", error, cards: [] },
    }),
  ])
  expect(remoteMain()).toBe(before)

  for (const mark of ["red", "web red"]) rmSync(join(lanes, mark))
  const landed = land("--batch", "a", "b")
  expect(landed.status, landed.output).toBe(0)
  expect(existsSync(FAILURES())).toBe(false)
}, 120_000)

test("the gate is told the affected tests, and apart from them the test files the change adds or edits, none it deletes", () => {
  const listed = ["tests/b.test.ts", "tests/new.test.ts", "tests/web.test.ts"]
  mainMoves({
    "tests/old.test.ts": RED,
    "lanes/gate.sh": `printf '%s\\n' "$@" > "$LANES/told"\n${GATE}`,
    "pstack.config.ts": CONFIG.replace(
      'command: () => ["sh", "lanes/gate.sh"]',
      'command: ({ affected, own }) => ["sh", "lanes/gate.sh", ...affected, "own:", ...own]',
    ).replace('list: () => ["true"]', `list: () => ["printf", "%s\\\\n", ...${JSON.stringify(listed)}]`),
  })
  git(["checkout", "--quiet", "-b", "card/a"])
  git(["rm", "--quiet", "tests/old.test.ts"])
  card("a", {
    "tests/web.test.ts": `${FLAKY}\n`,
    "tests/new.test.ts": RED,
    "web/page.ts": "export const page = 2\n",
  })

  const landed = land("--batch", "a")
  expect(landed.status, landed.output).toBe(0)
  expect(lines(join(lanes, "told"))).toEqual([
    ...listed,
    "own:",
    "tests/new.test.ts",
    "tests/web.test.ts",
  ])
}, 60_000)

const REPAIRS = CONFIG.replace(
  'command: () => ["sh", "lanes/gate.sh"]',
  `command: () => ["sh", "lanes/gate.sh", "./tests"],
    only: ({ files }) => ["sh", "lanes/gate.sh", ...files]`,
)

const TOLD = `printf '%s\\n' "$@" > "$LANES/told"\n${GATE.replaceAll("./tests", '"$@"')}`

const adds = (sum: number) =>
  scenario("b adds", `  expect(1 + 1).toBe(${sum})`)

const COUNTS = scenario("c counts", "  expect(1).toBe(1)")

const told = () => lines(join(lanes, "told"))

function redThen(
  repair: Readonly<Record<string, string>>,
  between: () => void = () => {},
  config = REPAIRS,
): Ran {
  mainMoves({ "pstack.config.ts": config, "lanes/gate.sh": TOLD })
  card("a", { "web/page.ts": "export const page = 2\n", "tests/b.test.ts": adds(3) })
  const red = land("--batch", "a")
  expect(red.status, red.output).toBe(1)
  expect(told()).toEqual(["./tests"])
  between()
  card("a", { "tests/b.test.ts": adds(2), ...repair })
  return land("--batch", "a")
}

test("a landing that repairs a red gate in test files alone runs the failed file and the edited one, and the rest that passed stand in, though main's docs moved; the gate then holds at its tree", () => {
  mainMoves({ "tests/c.test.ts": COUNTS })
  const landed = redThen({ "tests/web.test.ts": `${FLAKY}\n` }, () =>
    mainMoves({ "service.md": "# The service\n" }),
  )
  expect(landed.status, landed.output).toBe(0)
  expect(told()).toEqual(["tests/b.test.ts", "tests/web.test.ts"])
  expect(lanesAt(remoteMain())).toEqual([
    { lane: "gate", passed: true },
    { lane: "web", passed: true },
  ])
}, 120_000)

test("a repair that changes one line outside the tests runs the whole gate", () => {
  const landed = redThen({ "b/add.ts": "export const add = 2\n" })
  expect(landed.status, landed.output).toBe(0)
  expect(told()).toEqual(["./tests"])
}, 120_000)

test("a repair runs again a file that flaked in the red gate", () => {
  mainMoves({ "tests/c.test.ts": COUNTS })
  write({ flaky: "" }, lanes)
  const landed = redThen({})
  expect(landed.status, landed.output).toBe(0)
  expect(told()).toEqual(["tests/b.test.ts", "tests/web.test.ts"])
}, 120_000)

test("a second repair stands on what the first one ran and on what stood in for it", () => {
  const c = scenario("c adds", `  expect(existsSync(join(lanes, "c red"))).toBe(false)`)
  mainMoves({ "tests/c.test.ts": c })
  write({ "c red": "" }, lanes)
  const red = redThen({ "tests/b.test.ts": adds(4) }, () => rmSync(join(lanes, "c red")))
  expect(red.status, red.output).toBe(1)
  expect(told()).toEqual(["tests/b.test.ts", "tests/c.test.ts"])
  card("a", { "tests/b.test.ts": adds(2) })
  const landed = land("--batch", "a")
  expect(landed.status, landed.output).toBe(0)
  expect(told()).toEqual(["tests/b.test.ts"])
}, 120_000)

test("a gate that is red though each test it names passed leaves nothing to stand in", () => {
  mainMoves({
    "pstack.config.ts": REPAIRS,
    "lanes/gate.sh": `printf '%s\\n' "$@" > "$LANES/told"
"$BUN" test --reporter=junit --reporter-outfile="$OUT/gate.junit.xml" "$@"
[ ! -e "$LANES/dies" ] || exit 9
`,
  })
  write({ dies: "" }, lanes)
  card("a", { "web/page.ts": "export const page = 2\n" })
  expect(land("--batch", "a").status).toBe(9)
  rmSync(join(lanes, "dies"))
  card("a", { "tests/b.test.ts": adds(2) })
  const landed = land("--batch", "a")
  expect(landed.status, landed.output).toBe(0)
  expect(told()).toEqual(["./tests"])
}, 120_000)

test("a red gate where a file broke outside its tests, which its JUnit does not say, leaves nothing to stand in", () => {
  const broken = `import { describe, expect, test } from "bun:test"
import { page } from "../web/page"
test("a first test", () => expect(1).toBe(1))
describe("the page", () => {
  if (page === 2) throw new Error("no page 2")
  test("is there", () => expect(page).toBe(1))
})
`
  mainMoves({ "tests/f.test.ts": broken })
  const red = redThen({})
  expect(red.status, red.output).toBe(1)
  expect(told()).toContain("./tests")
}, 120_000)

test("a red gate with a failed file that gate.tests does not match leaves nothing to stand in", () => {
  mainMoves({
    "tests/c.test.ts": COUNTS,
    "tests/d.test.ts": scenario("d", `  expect(existsSync(join(lanes, "d red"))).toBe(false)`),
  })
  write({ "d red": "" }, lanes)
  const narrow = REPAIRS.replace(
    'path.startsWith("tests/")',
    'path.startsWith("tests/") && path !== "tests/d.test.ts"',
  )
  const red = redThen({}, () => {}, narrow)
  expect(red.status, red.output).toBe(1)
  expect(told()).toEqual(["./tests"])
}, 120_000)

test("a file that failed in one job of a red gate and passed in another is not proven, and a later red gate that proves nothing ends what an earlier one proved", async () => {
  mainMoves({ "tests/c.test.ts": COUNTS, "pstack.config.ts": REPAIRS })
  const junit = (verdict: string) =>
    `<testsuites><testsuite name="tests/web.test.ts" file="tests/web.test.ts"><testcase name="${verdict}" file="tests/web.test.ts">${verdict === "red" ? "<failure/>" : ""}</testcase></testsuite><testsuite name="tests/c.test.ts" file="tests/c.test.ts"><testcase name="c" file="tests/c.test.ts"/></testsuite></testsuites>`
  write({ "one/gate.junit.xml": junit("red"), "two/gate.junit.xml": junit("green") }, state)
  const jobs = ["one", "two"].map((name, at) => ({
    ...{ results: join(state, name), red: at === 0, log: "" },
  }))
  await recordRedGate(root, remoteMain(), () => true, [], jobs)
  expect(JSON.parse(readFileSync(join(root, ".git", "pstack", "red-gates.json"), "utf8"))).toEqual([
    { commit: remoteMain(), passed: ["tests/c.test.ts"] },
  ])

  const later = mainMoves({ "tests/b.test.ts": adds(2) })
  expect((await repairOf(loadConfig(root), root, later))?.stand).toEqual(["tests/c.test.ts"])
  const dead = { results: undefined, red: true, log: "" }
  await recordRedGate(root, later, () => true, [], [dead])
  expect(await repairOf(loadConfig(root), root, later)).toBeUndefined()
})

test("red checks start no other job and name every failed check", () => {
  const before = remoteMain()
  card("a", { "web/page.ts": "export const page = 2\n" })
  write({ unformatted: "", untyped: "" }, lanes)

  const red = land("--batch", "a")
  expect(red.status, red.output).toBe(1)
  expect(red.jobs.map((job) => job.replace(/-\w{10}$/u, ""))).toEqual(["land-checks"])
  const checks = ["unformatted", "untyped"].map((mark) => `sh lanes/check.sh ${mark}: exit 1`)
  expect(lastLine(red)).toEndWith(` checks ${checks.join("; ")}`)
  expect(failures()).toEqual(
    ["unformatted", "untyped"].map((mark, at) =>
      expect.objectContaining({ test: checks[at], error: `page.ts(1,2): error TS1: ${mark}` }),
    ),
  )
  expect(remoteMain()).toBe(before)
}, 60_000)

test("a lane that fails and names no failed test says so in failures.json, with the end of its output, or with what its JUnit lacks when it exited 0", () => {
  card("a", { "lanes/web.sh": "echo the browser is gone\nexit 7\n", "web/page.ts": "" })
  const red = land("--batch", "a")
  expect(red.status, red.output).toBe(7)
  expect(failures()).toEqual([
    expect.objectContaining({ lane: "web", test: null, file: null, error: "the browser is gone" }),
  ])

  const skipped = 'import { test } from "bun:test"\ntest.skip("later", () => {})\n'
  card("b", { "web/later.test.ts": skipped })
  expect(land("--batch", "b").status).toBe(1)
  expect(failures()).toEqual([
    expect.objectContaining({
      ...{ lane: "web", test: null, error: "JUnit: 1 passed, 0 failed, 1 skipped" },
    }),
  ])
}, 60_000)

test("two batches integrated in the same second each get a branch of their own at their own tip", async () => {
  card("a", { "docs/a.md": "# A\n" })
  card("b", { "docs/b.md": "# B\n" })
  git(["config", "user.name", "test"])
  git(["config", "user.email", "test@localhost"])
  const main = remoteMain()
  setSystemTime(new Date("2026-01-01T10:00:00Z"))
  try {
    const first = await integrate(root, main, ["card/a"])
    const second = await integrate(root, main, ["card/b"])
    expect(second.branch).not.toBe(first.branch)
    expect([first, second].map(({ branch }) => git(["rev-parse", branch]))).toEqual([
      first.tip,
      second.tip,
    ])
  } finally {
    setSystemTime()
  }
}, 60_000)

test("a batch leaves out a card whose merge into main conflicts, naming it, and lands the rest", () => {
  const a = card("a", { "docs/a.md": "# A\n" })
  card("b", { "service.md": "# A service, b's\n" })
  const moved = mainMoves({ "service.md": "# A service, main's\n" })

  const ran = land("--batch", "a", "b")
  expect(ran.status, ran.output).toBe(0)
  const landed = remoteMain()
  expect(parents(landed)).toEqual([moved, a])
  expect(git(["for-each-ref", "--format=%(objectname)", "refs/heads/integration/"])).toBe(landed)
  expect(ran.stdout.split("\n").some((line) => line.includes("card/b left the batch"))).toBe(true)
}, 60_000)

test("a tip main has moved past is merged with main, not refused, and one whose merge conflicts stops the landing", () => {
  const a = card("a", { "docs/a.md": "# A\n" })
  card("b", { "service.md": "# A service, b's\n" })
  const moved = mainMoves({ "service.md": "# A service, main's\n" })

  const conflicting = land("card/b")
  expect(conflicting.status, conflicting.output).toBe(1)
  expect(remoteMain()).toBe(moved)

  const ran = land("card/a")
  expect(ran.status, ran.output).toBe(0)
  expect(parents(remoteMain())).toEqual([moved, a])
}, 60_000)
