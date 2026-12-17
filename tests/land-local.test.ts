import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")
const STAND_INS = ["codex", "agy", "opencode", "pi", "boat"]
const SIGN_IN = /^(?:GIT|PSTACK|ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE)_/u
const GUIDES = "STYLE.md and each folder's NOTES.md"

const CLAUDE = String.raw`#!/bin/sh
printf '%s\n' "$*" | tr '\n' ' ' >> "$HOME/claude-calls"; echo >> "$HOME/claude-calls"
case "$*" in
  *dev-build*)
    printf 'a service that greets\n' > service.txt
    mkdir -p .dev/done && git mv .dev/todo/greet.md .dev/done/greet.md
    printf '\n## Result\n\nBuilt here.\n' >> .dev/done/greet.md
    git commit -q -am "feat: the service greets" -m "Card: greet"
    said="built" ;;
  *dev-review*) said="REVIEW-VERDICT: PASS" ;;
  *) said="done" ;;
esac
printf '{"type":"result","result":"%s","session_id":"s","total_cost_usd":0.5,"num_turns":2}\n' "$said"
`

const JUNIT = '<testsuite name="tests/service.sh" file="tests/service.sh" time="1.5"></testsuite>'

const CARD = `---
created: 2026-01-01
kind: feat
priority: low
touches: [service.txt]
---

# The service greets
`

let scratch: string
let root: string
let origin: string
let home: string
let env: Record<string, string>

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function pstack(...args: string[]): { readonly status: number | null; readonly output: string } {
  const ran = spawnSync(process.execPath, ["run", PSTACK, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

function commit(files: Readonly<Record<string, string>>, message: string): void {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", message])
  git(["push", "--quiet", "origin", "main"])
}

const lead = (...path: readonly string[]): string => join(root, ".git", "pstack", ...path)

const records = (name: string): readonly Record<string, unknown>[] =>
  existsSync(lead(name))
    ? readFileSync(lead(name), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : []

const landJobs = () =>
  records("jobs.jsonl").flatMap(({ event, job, type, exit }) =>
    String(job).startsWith("land-")
      ? [{ event, job: String(job).replace(/-\w{10}$/u, ""), type, exit }]
      : [],
  )

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "land anywhere ")))
  root = join(scratch, "a service")
  origin = join(scratch, "origin.git")
  home = join(scratch, "home")
  const bin = join(scratch, "bin")
  for (const folder of [root, home, bin]) mkdirSync(folder, { recursive: true })
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  writeFileSync(join(bin, "claude"), CLAUDE)
  for (const name of STAND_INS) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\necho "a test called the real ${name}" >&2\nexit 97\n`,
    )
  }
  for (const name of ["claude", ...STAND_INS]) chmodSync(join(bin, name), 0o755)
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !SIGN_IN.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  const init = pstack("init")
  if (init.status !== 0) throw new Error(init.output)
  git(["remote", "add", "origin", origin])
  commit(
    {
      Makefile: `test:\n\t@grep -q greets service.txt\n\t@printf '${JUNIT}' > "$$PSTACK_OUT/gate.junit.xml"\n`,
      "service.txt": "a service\n",
      ".dev/todo/greet.md": CARD,
    },
    "a service, pstack and one card",
  )
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

test("a card shaped in a repository pstack init started is built and reviewed on the local runner and lands by pstack land --batch: origin's main moves to a merge holding it with the card in done/, its checks and gate run on this machine one at a time, and vm ps and vm cost read the local jobs", () => {
  const built = pstack("vm", "card", "greet")
  expect(built.status, built.output).toBe(0)
  const card = git(["rev-parse", "card/greet"])

  const landed = pstack("land", "--batch", "greet")
  expect(landed.status, landed.output).toBe(0)
  const main = git(["rev-parse", "main"], origin)
  expect(git(["rev-parse", "main"])).toBe(main)
  expect(git(["merge-base", "--is-ancestor", card, main])).toBe("")
  const ledger = git(["ls-tree", "-r", "--name-only", main, ".dev"]).split("\n")
  expect(ledger).toContain(".dev/done/greet.md")
  expect(ledger).not.toContain(".dev/todo/greet.md")
  expect(landJobs()).toEqual([
    { event: "start", job: "land-checks", type: "local", exit: undefined },
    { event: "end", job: "land-checks", type: "local", exit: 0 },
    { event: "start", job: "land-gate", type: "local", exit: undefined },
    { event: "end", job: "land-gate", type: "local", exit: 0 },
  ])
  expect(
    records("gates.jsonl").map(({ commit, lane, passed }) => ({ commit, lane, passed })),
  ).toEqual([{ commit: main, lane: "gate", passed: true }])
  expect(JSON.parse(readFileSync(join(root, ".git", "pstack", "times.json"), "utf8"))).toEqual({
    "tests/service.sh": 1.5,
  })
  expect(git(["branch", "--list", "card/greet"])).toBe("")
  expect(
    records("landings.jsonl").map(({ sha, cards, failed }) => ({ sha, cards, failed })),
  ).toEqual([{ sha: main, cards: ["greet"], failed: [] }])

  appendFileSync(
    lead("jobs.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), event: "start", job: "card-next", type: "local", pid: process.pid })}\n`,
  )
  const ps = pstack("vm", "ps", "--json")
  expect(ps.status, ps.output).toBe(0)
  expect(JSON.parse(ps.output)).toMatchObject({
    jobs: [{ name: "card-next", counted: true, holder: process.pid }],
    counted: 1,
    machinery: 0,
    pool: null,
    starts: null,
  })
  expect(pstack("vm", "ps").status).toBe(0)
  const cost = pstack("vm", "cost", "--json")
  expect(cost.status, cost.output).toBe(0)
  expect(JSON.parse(cost.output)).toMatchObject({
    kinds: { card: { jobs: 2 }, land: { jobs: 2 } },
    starts: null,
  })
  expect(pstack("vm", "cost").status).toBe(0)
}, 120_000)

test("a small change in a repository pstack init started lands by pstack land --fast on the local runner after one review whose prompt names the guides its config sets, one job at a time, and main's gate runs after it", () => {
  const config = readFileSync(join(root, "pstack.config.ts"), "utf8")
  commit(
    { "pstack.config.ts": config.replace('guides: ""', `guides: ${JSON.stringify(GUIDES)}`) },
    "the repository's guides",
  )
  git(["checkout", "--quiet", "-b", "fix/greet"])
  writeFileSync(join(root, "service.txt"), "a service that greets\n")
  git(["commit", "--quiet", "-am", "fix: the service greets"])
  git(["checkout", "--quiet", "main"])

  const landed = pstack("land", "--fast", "fix/greet")
  expect(landed.status, landed.output).toBe(0)
  const main = git(["rev-parse", "main"], origin)
  expect(main).toBe(git(["rev-parse", "fix/greet"]))
  const reviews = readFileSync(join(home, "claude-calls"), "utf8").trim().split("\n")
  expect(reviews).toHaveLength(1)
  expect(reviews[0]).toContain(`checklist (${GUIDES}), before it lands`)
  expect(
    records("jobs.jsonl").map(({ event, job, type }) => ({
      event,
      job: String(job).replace(/-\w{10}$/u, ""),
      type,
    })),
  ).toEqual(
    ["land-checks", "review", "land-affected", "land-gate"].flatMap((job) => [
      { event: "start", job, type: "local" },
      { event: "end", job, type: "local" },
    ]),
  )
  expect(
    records("gates.jsonl").map(({ commit, lane, passed }) => ({ commit, lane, passed })),
  ).toEqual([
    { commit: main, lane: "gate", passed: false },
    { commit: main, lane: "gate", passed: true },
  ])
}, 120_000)

test("a local vm job whose name is no VM name is refused before it runs or writes anything", () => {
  const before = readdirSync(join(root, ".git")).sort()
  const ran = pstack("vm", "job", "nested/name", "main", "--", "true")
  expect(ran.status).not.toBe(0)
  expect(readdirSync(join(root, ".git")).sort()).toEqual(before)
})
