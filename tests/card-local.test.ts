import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PSTACK, writeConfig } from "./vm"

const RULES = "- Run only the card's own scenario, red first."

const CLAUDE = String.raw`#!/bin/sh
printf '%s\n' "$*" | tr '\n' ' ' >> "$HOME/claude-calls"; echo >> "$HOME/claude-calls"
env >> "$HOME/claude.env"
case "$*" in
  *dev-build*)
    if [ -f .dev/todo/demo.md ]; then
      mkdir -p .dev/done && git mv .dev/todo/demo.md .dev/done/demo.md
      printf '\n## Result\n\nBuilt here.\n' >> .dev/done/demo.md
      git commit -q -am "docs(dev): the demo card is built" -m "Card: demo"
    fi
    said="built" ;;
  *dev-review*) said="REVIEW-VERDICT: $(cat "$HOME/verdict" 2>/dev/null || echo PASS)" ;;
  *) said="fixed" ;;
esac
if [ -f "$HOME/limited" ]; then
  echo '{"type":"result","is_error":true,"result":"Claude AI usage limit reached","session_id":"s","total_cost_usd":0.25,"num_turns":1}'
  exit 1
fi
printf '{"type":"result","result":"%s","session_id":"s","total_cost_usd":0.5,"num_turns":3}\n' "$said"
`

let scratch: string
let root: string
let home: string
let env: Record<string, string>

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "local card ")))
  root = join(scratch, "the service")
  home = join(scratch, "home")
  const bin = join(scratch, "bin")
  for (const folder of [join(root, ".dev", "todo"), home, bin])
    mkdirSync(folder, { recursive: true })
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  writeFileSync(join(bin, "claude"), CLAUDE)
  chmodSync(join(bin, "claude"), 0o755)
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:GIT|PSTACK|ANTHROPIC|CLAUDE)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(
    join(root, ".dev", "todo", "demo.md"),
    "---\ncreated: 2026-01-01\nkind: chore\npriority: low\ntouches: [service.txt]\n---\n\n# A demo card\n",
  )
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root, "local", RULES)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "a service with one card"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function card(id = "demo"): { readonly status: number | null; readonly output: string } {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "vm", "card", id], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const lead = (...path: readonly string[]): string => join(root, ".git", "pstack", ...path)

const jobs = (): readonly Record<string, unknown>[] =>
  readFileSync(lead("jobs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)

const calls = (): readonly string[] =>
  readFileSync(join(home, "claude-calls"), "utf8").trim().split("\n")

test("a card job on the local runner builds and reviews the card in a worktree beside the checkout and ends 0, the card in done/ on card/<id> with its PASS note, its start and end lines in jobs.jsonl and its turns in its log", () => {
  const ran = card()
  expect(ran.status, ran.output).toBe(0)
  const tip = git(["rev-parse", "card/demo"])
  expect(git(["ls-tree", "-r", "--name-only", tip, ".dev"])).toBe(".dev/done/demo.md")
  expect(git(["notes", "--ref=refs/notes/review", "show", tip])).toMatch(/^PASS .* claude\/opus$/u)
  const tree = join(scratch, "the service-worktrees", "demo")
  expect(git(["rev-parse", "--abbrev-ref", "HEAD"], tree)).toBe("card/demo")
  expect(git(["rev-parse", "HEAD"])).toBe(git(["rev-parse", "main"]))
  expect(jobs()).toEqual([
    expect.objectContaining({ event: "start", job: "card-demo", card: "demo", type: "local" }),
    expect.objectContaining({ event: "end", job: "card-demo", exit: 0, usd: 1 }),
  ])
  expect(calls().map((call) => /dev-(?:build|review)/u.exec(call)?.[0])).toEqual([
    "dev-build",
    "dev-review",
  ])
  expect(calls()[0]).toContain(RULES)
  const log = readFileSync(lead("logs", "vm", "card-demo.log"), "utf8")
  expect(log).toContain("== review-1: exit 0, $0.5, 3 turns")
  expect(log).toEndWith("== exit 0\n")
}, 60_000)

test("a card job on the local runner whose review asks for changes after its last fix round ends 2 with no PASS note, and one whose repository's check fails gets a fix turn for it first", () => {
  writeFileSync(join(home, "verdict"), "CHANGES")
  writeFileSync(join(home, "unchecked"), "")
  const ran = card()
  expect(ran.status, ran.output).toBe(2)
  const tip = git(["rev-parse", "card/demo"])
  expect(git(["ls-tree", "-r", "--name-only", tip, ".dev"])).toBe(".dev/done/demo.md")
  const notes = spawnSync("git", ["notes", "--ref=refs/notes/review", "show", tip], {
    cwd: root,
    env,
  })
  expect(notes.status).not.toBe(0)
  expect(calls()[1]).toContain('test ! -f "$HOME/unchecked"')
  expect(calls().filter((call) => call.includes("dev-review"))).toHaveLength(3)
  expect(jobs().at(-1)).toMatchObject({ event: "end", job: "card-demo", exit: 2 })
}, 60_000)

test("a card job on the local runner is refused with 69 at maxJobs or at STOP before it claims its branch, and one that hits a usage limit ends 75 and pauses the jobs that run a model", () => {
  mkdirSync(lead(), { recursive: true })
  const running = { at: new Date().toISOString(), event: "start", type: "local", pid: process.pid }
  writeFileSync(lead("jobs.jsonl"), `${JSON.stringify({ ...running, job: "card-other" })}\n`)
  writeFileSync(lead("limits.json"), JSON.stringify({ maxJobs: 1 }))
  const full = card()
  expect(full.status, full.output).toBe(69)
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  rmSync(lead("limits.json"))
  writeFileSync(lead("STOP"), "")
  expect(card().status).toBe(69)
  expect(existsSync(join(home, "claude-calls"))).toBe(false)
  rmSync(lead("STOP"))

  writeFileSync(join(home, "limited"), "")
  const limited = card()
  expect(limited.status, limited.output).toBe(75)
  expect(existsSync(lead("pause-until"))).toBe(true)
  expect(card().status).toBe(69)
}, 60_000)

test("a card job on the local runner gives each provider variable of its environment to its own host's turns alone: Claude's turns keep ANTHROPIC_API_KEY without OPENAI_API_KEY, and a repository check that prints its environment holds neither", () => {
  const anthropic = `made-up-anthropic-${process.pid}`
  const openai = `made-up-openai-${process.pid}`
  writeConfig(root, "local", RULES, ["env"])
  git(["commit", "--quiet", "-am", "a check that prints its environment"])
  env = { ...env, ANTHROPIC_API_KEY: anthropic, OPENAI_API_KEY: openai }
  const ran = card()
  expect(ran.status, ran.output).toBe(0)
  const claude = readFileSync(join(home, "claude.env"), "utf8")
  expect(claude).toContain(`ANTHROPIC_API_KEY=${anthropic}`)
  expect(claude).not.toContain(openai)
  const check = readFileSync(lead("jobs", "card-demo", "check-1.out"), "utf8")
  expect(check).toContain(`HOME=${home}`)
  for (const value of [anthropic, openai]) expect(check).not.toContain(value)
}, 60_000)
