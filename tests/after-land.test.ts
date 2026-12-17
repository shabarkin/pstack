import { afterEach, beforeEach, expect, test } from "bun:test"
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

const ADAPTER = resolve(import.meta.dir, "adapter.ts")

let scratch: string
let root: string
let origin: string
let state: string
let env: Record<string, string>

const front = (status: string) =>
  `---\ncreated: 2026-01-01\nkind: chore\npriority: high\ntouches: [docs]\n---\n\n# A ${status} card\n`

const HOOK = `printf '%s %s\\n' "$1" "$PWD" >> "$ADAPTER_STATE/hook"
test ! -f "$ADAPTER_STATE/hook-fails"
`

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "after land ")))
  root = join(scratch, "the core")
  origin = join(scratch, "the origin.git")
  state = join(scratch, "adapter")
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("GIT_"),
  )
  for (const dir of [state, join(scratch, "home"), root]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(state, "hook.sh"), HOOK)
  env = {
    ...Object.fromEntries(inherited),
    HOME: join(scratch, "home"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ADAPTER_STATE: state,
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  commit(
    {
      ".dev/features/demo/PLAN.md":
        "# Demo\n\n## Progress\n\n(none yet)\n\n## Open questions\n\nNone.\n",
      ".dev/features/demo/todo/demo.md": front("demo"),
      ".dev/features/demo/todo/dirty.md": front("dirty"),
      ".dev/features/demo/todo/other.md": front("other"),
      ".dev/features/finished/PLAN.md":
        "# Finished\n\n## Goal\n\nIt finished.\n\n## Progress\n\n(none yet)\n",
      ".dev/features/finished/done/finished.md": front("finished"),
    },
    "start the service",
  )
  git(["remote", "add", "origin", origin])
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

const leadDir = () => join(root, ".git", "pstack")

interface Ran {
  readonly status: number | null
  readonly output: string
}

function lead(script: string, args: readonly string[]): Ran {
  const result = spawnSync(process.execPath, [ADAPTER, script, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

const lines = (file: string): readonly string[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
    : []

function cardBranch(id: string): string {
  git(["checkout", "--quiet", "-b", `card/${id}`, "main"])
  mkdirSync(join(root, ".dev/features/demo/done"), { recursive: true })
  git(["mv", `.dev/features/demo/todo/${id}.md`, `.dev/features/demo/done/${id}.md`])
  const tip = commit({ [`docs/${id}.md`]: `# ${id}\n` }, `docs: ${id}\n\nCard: ${id}`)
  git(["checkout", "--quiet", "main"])
  return tip
}

function landed(...branches: readonly string[]): string {
  for (const branch of branches) {
    git(["merge", "--quiet", "--no-ff", "-m", `Merge branch '${branch}'`, branch])
  }
  const pushed = lead("push", ["main"])
  expect(pushed.status, pushed.output).toBe(0)
  return git(["rev-parse", "main"])
}

interface Landing {
  readonly at: string
  readonly sha: string
  readonly cards: readonly string[]
  readonly failed: readonly string[]
  readonly kept: readonly string[]
  readonly unrecorded: readonly string[]
  readonly archived: readonly string[]
}

const landings = (): readonly Landing[] =>
  lines(join(leadDir(), "landings.jsonl")).map((line) => JSON.parse(line))

test("a landing's merged card branches and clean worktrees go, its cards' VMs are asked to go, a dirty worktree stays, only the archive is pushed as a ledger commit, and the hook runs once on the landed commit in the main checkout", () => {
  git(["push", "--quiet", "origin", "main"])
  const demo = cardBranch("demo")
  git(["push", "--quiet", "origin", "card/demo"])
  cardBranch("dirty")
  const clean = `${root}-worktrees/demo`
  const dirty = `${root}-worktrees/dirty`
  git(["worktree", "add", "--quiet", clean, "card/demo"])
  git(["worktree", "add", "--quiet", dirty, "card/dirty"])
  write({ "notes.txt": "work in progress\n" }, dirty)
  const sha = landed("card/demo", "card/dirty")

  const ran = lead("after-land", [sha])
  expect(ran.status, ran.output).toBe(0)

  expect(git(["branch", "--list", "card/demo"])).toBe("")
  expect(git(["branch", "--list", "--format=%(refname)", "card/*"], origin)).toBe("")
  expect(existsSync(clean)).toBe(false)
  expect(existsSync(join(dirty, "notes.txt"))).toBe(true)
  expect(git(["branch", "--list", "--format=%(refname:short)", "card/dirty"])).toBe("card/dirty")
  expect(lines(join(state, "vms"))).toEqual(["card-demo", "card-dirty"])

  const tip = git(["rev-parse", "main"], origin)
  expect(git(["log", "--format=%s", `${sha}..${tip}`]).split("\n")).toEqual([
    "chore(dev): cut finished's archive to its summary",
    "chore(dev): archive finished",
  ])
  expect(git(["rev-parse", "main"])).toBe(tip)
  expect(git(["worktree", "list", "--porcelain"]).match(/^worktree /gmu)?.length).toBe(2)
  const sent = lines(join(leadDir(), "pushes.jsonl")).map((line) => JSON.parse(line).refs)
  expect(sent).toContainEqual([{ ref: "refs/heads/main", from: sha, to: tip }])
  expect(sent).toContainEqual([{ ref: "refs/heads/card/demo", from: demo, to: null }])
  expect(lines(join(state, "hook"))).toEqual([`${sha} ${root}`])

  expect(landings()).toEqual([
    {
      at: expect.any(String),
      sha,
      cards: ["demo", "dirty"],
      failed: [],
      kept: [dirty],
      unrecorded: [],
      archived: ["finished"],
    },
  ])
}, 60_000)

test("a hook that fails is reported and the landing stays, a local main that moved keeps its commit, and a commit on origin's main that no checked push sent is reported", () => {
  const pushed = lead("push", ["main"])
  expect(pushed.status, pushed.output).toBe(0)
  const other = join(scratch, "other clone")
  git(["clone", "--quiet", origin, other], scratch)
  const straight = commit({ "docs/other.md": "# Another page\n" }, "docs: another page", other)
  git(["push", "--quiet", "origin", "main"], other)
  git(["pull", "--quiet", "--ff-only", "origin", "main"])
  cardBranch("demo")
  const sha = landed("card/demo")
  git(["checkout", "--quiet", "card/demo"])
  const later = commit({ "docs/demo.md": "# demo, again\n" }, "docs: demo again")
  git(["push", "--quiet", "origin", "card/demo"])
  git(["checkout", "--quiet", "main"])
  const local = commit({ "docs/local.md": "# Local\n" }, "docs: a local note")
  write({ "hook-fails": "" }, state)

  const ran = lead("after-land", [sha])
  expect(ran.status, ran.output).toBe(1)

  expect(git(["rev-parse", "main~2"], origin)).toBe(sha)
  expect(git(["rev-parse", "main"])).toBe(local)
  expect(git(["rev-parse", "card/demo"])).toBe(later)
  expect(git(["rev-parse", "card/demo"], origin)).toBe(later)
  const first = {
    at: expect.any(String),
    sha,
    cards: ["demo"],
    failed: ["hook"],
    kept: ["card/demo"],
    unrecorded: [straight],
    archived: ["finished"],
  }
  expect(landings()).toEqual([first])

  const mark = join(leadDir(), "audited")
  writeFileSync(mark, "0123456789abcdef0123456789abcdef01234567\n")
  expect(lead("after-land", [sha]).status).toBe(1)
  expect(landings()).toEqual([
    first,
    { ...first, failed: ["hook", "audit"], unrecorded: [], archived: [] },
  ])
  expect(readFileSync(mark, "utf8")).toBe("0123456789abcdef0123456789abcdef01234567\n")
}, 60_000)

test("a ledger commit of a path edited, and one added, in the main checkout pushes them, and local main follows over that edit, keeping every other edit", () => {
  const pushed = lead("push", ["main"])
  expect(pushed.status, pushed.output).toBe(0)
  const card = ".dev/features/demo/todo/other.md"
  const plan = ".dev/features/demo/PLAN.md"
  const added = ".dev/features/demo/done/follow-up.md"
  write({
    [card]: `${front("other")}\nThe owner's choice.\n`,
    [added]: front("follow-up"),
    [plan]: "# Demo, being edited\n",
  })

  const ran = lead("ledger", ["commit", "chore(dev): the owner's choice", card, added])
  expect(ran.status, ran.output).toBe(0)

  const tip = git(["rev-parse", "main"], origin)
  expect(git(["show", `${tip}:${card}`])).toContain("The owner's choice.")
  expect(git(["show", `${tip}:${added}`])).toBe(front("follow-up").trim())
  expect(git(["rev-parse", "main"])).toBe(tip)
  expect(git(["status", "--porcelain"])).toBe(`M ${plan}`)
}, 60_000)
