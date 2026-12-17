import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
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
const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")

let scratch: string
let root: string
let origin: string
let state: string
let env: Record<string, string>

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "archive ")))
  root = join(scratch, "the core")
  origin = join(scratch, "the origin.git")
  state = join(scratch, "adapter")
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("GIT_"),
  )
  for (const dir of [join(scratch, "home"), root, state]) mkdirSync(dir)
  env = {
    ...Object.fromEntries(inherited),
    HOME: join(scratch, "home"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ADAPTER_STATE: state,
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  git(["remote", "add", "origin", origin])
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function git(args: readonly string[], cwd = root, extra: Record<string, string> = {}): string {
  const result = spawnSync("git", args, { cwd, env: { ...env, ...extra }, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

function write(files: Readonly<Record<string, string>>, cwd = root): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
}

function commit(files: Readonly<Record<string, string>>, message: string, date?: string): string {
  write(files)
  git(["add", "-A"])
  const at = date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  git(["commit", "--quiet", "-m", message], root, at)
  return git(["rev-parse", "HEAD"])
}

interface Ran {
  readonly status: number | null
  readonly output: string
}

function archive(args: readonly string[]): Ran {
  const result = spawnSync(process.execPath, [ADAPTER, "archive", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

interface BoardJson {
  readonly cards: readonly {
    readonly id: string
    readonly status: string
    readonly ready: boolean
  }[]
  readonly problems: readonly { readonly kind: string; readonly subject: string }[]
}

function board(): BoardJson {
  const result = spawnSync(process.execPath, [PSTACK, "board", "--json"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const card = (title: string, extra = "") =>
  `---\ncreated: 2026-01-01\nkind: chore\npriority: medium\ntouches: [docs]\n${extra}---\n\n# ${title}\n\n## Result\n\nDone.\n`

const plan = (title: string, progress: readonly string[]) =>
  [
    `# ${title}`,
    "",
    "## Goal",
    "",
    `The goal of ${title}, which a later reader needs: what it changes for the operator, in a few lines.`,
    "",
    "## Non-goals",
    "",
    "- Anything outside the goal.",
    "",
    "## Decisions",
    "",
    "- **D1 One way.** The feature does its work one way, and the decision still governs it.",
    "- **D2 Another.** A second decision, which the summary keeps as well.",
    "",
    "## Cards",
    "",
    "1. `one-card`: the first card.",
    "2. `two-card`: the second card.",
    "",
    "## Progress",
    "",
    ...progress,
    "",
    "## Exit criteria",
    "",
    "- The feature's measure holds when checked for real.",
    "",
    "## Open questions",
    "",
    "None.",
    "",
  ].join("\n")

const LANDED = [
  "- 2026-10-01 `one-card` landed at `0123456789`: The first card. 1 of 2 cards done.",
  "- 2026-10-02 `two-card` landed at `abcdef0123`: The second card. 2 of 2 cards done.",
]

function ledger(): void {
  commit(
    {
      "ROADMAP.md": [
        "# Roadmap",
        "",
        "## Now",
        "",
        "- **Finished** ([.dev/features/finished/](.dev/features/finished/PLAN.md)). It finishes",
        "  things. A second sentence.",
        "- **Open** ([.dev/features/open/](.dev/features/open/PLAN.md)). Still open.",
        "",
        "## Done",
        "",
        "Each finished feature, cut to one summary.",
        "",
        "- [Older](.dev/archive/older.md): an older feature.",
        "",
      ].join("\n"),
      ".dev/archive/older.md": "---\narchived: 2026-01-01\ncards: [older-card]\n---\n\n# Older\n",
      ".dev/features/finished/PLAN.md": plan("Finished", LANDED),
      ".dev/features/finished/done/one-card.md": card("The first card"),
      ".dev/features/finished/done/two-card.md": card("The second card"),
      ".dev/features/finished/screens/a.html": "<p>a screen</p>\n",
      ".dev/features/open/PLAN.md": plan("Open", LANDED),
      ".dev/features/open/done/four-card.md": card("The fourth card"),
      ".dev/features/open/todo/five-card.md": card("The fifth card").replace(
        "## Result",
        "## Acceptance",
      ),
      ".dev/todo/follow-up.md": card("A follow-up", "source: finished\n").replace(
        "## Result\n\nDone.",
        "## Acceptance\n\nIt builds on [the first card](../features/finished/done/one-card.md).",
      ),
    },
    "the ledger",
  )
  git(["push", "--quiet", "origin", "main"])
}

test("a feature with no open card is archived in two commits on origin's main, which the repository's check saw before the push, and git sees the rename", () => {
  ledger()
  const before = git(["rev-parse", "main"])

  const ran = archive(["feature", "finished"])
  expect(ran.status, ran.output).toBe(0)

  const tip = git(["rev-parse", "main"], origin)
  const commits = git(["rev-list", "--reverse", `${before}..${tip}`]).split("\n")
  expect(commits).toHaveLength(2)
  const [move = "", cut = ""] = commits
  expect(git(["rev-parse", "main"])).toBe(tip)
  expect(readFileSync(join(state, "checks"), "utf8")).toBe(`refs/heads/main ${tip}\n`)

  const changed = git(["show", "--format=", "--name-status", "-M", move]).split("\n")
  expect(changed).toContainEqual(
    expect.stringMatching(
      /^R\d+\t\.dev\/features\/finished\/PLAN\.md\t\.dev\/archive\/finished\.md$/u,
    ),
  )
  expect(changed).toContain("D\t.dev/features/finished/done/one-card.md")
  expect(changed).toContain("D\t.dev/features/finished/screens/a.html")
  const moved = git(["show", `${move}:.dev/archive/finished.md`])
  expect(moved).toMatch(
    /^---\narchived: \d{4}-\d{2}-\d{2}\ncards: \[one-card, two-card\]\n---\n\n# Finished\n/u,
  )
  const roadmap = git(["show", `${move}:ROADMAP.md`])
  expect(roadmap).not.toContain(".dev/features/finished/")
  expect(roadmap).toContain("- **Open** ([.dev/features/open/]")
  const done = roadmap.slice(roadmap.indexOf("## Done"))
  expect(done).toContain("- [Older](.dev/archive/older.md): an older feature.\n")
  expect(done).toMatch(/^- \[Finished\]\(\.dev\/archive\/finished\.md\): It finishes things\.$/mu)
  expect(git(["show", `${move}:.dev/todo/follow-up.md`])).toContain("It builds on `one-card`.")

  const summary = git(["show", `${cut}:.dev/archive/finished.md`])
  expect(summary).toContain("## Goal\n\nThe goal of Finished")
  expect(summary).toContain("- **D2 Another.**")
  expect(summary).toContain("## Exit criteria\n\n- The feature's measure holds")
  expect(summary).toContain("`follow-up`")
  expect(summary).not.toContain("## Cards")
  expect(summary).not.toContain("## Non-goals")
  expect(summary).not.toContain("landed at")
  expect(
    git(["log", "--follow", "--format=%H", "--", ".dev/archive/finished.md"]).split("\n"),
  ).toHaveLength(3)

  const after = board()
  expect(after.cards.some((row) => row.id === "one-card")).toBe(false)
  expect(after.problems.map((p) => `${p.kind} ${p.subject}`)).not.toContain(
    "unknown-feature finished",
  )
  expect(after.problems.filter((p) => p.kind === "unknown-dependency")).toEqual([])
}, 60_000)

test("a feature with a card not done is not archived, nor one whose push the repository's check refuses", () => {
  ledger()
  const before = git(["rev-parse", "main"], origin)

  const open = archive(["feature", "open"])
  expect(open.status).toBe(1)
  expect(open.output).toContain("1 card not done")
  write({ refuse: "" }, state)
  expect(archive(["feature", "finished"]).status).toBe(1)

  expect(git(["rev-parse", "main"], origin)).toBe(before)
  expect(git(["rev-parse", "main"])).toBe(before)
}, 60_000)

test("the loose roll-up keeps every id in cards:, deletes the cards' files, and the board still counts them done", () => {
  const now = new Date()
  const month = now.toISOString().slice(0, 7)
  commit(
    {
      ".dev/todo/old-b.md": card("The second old card").replace("## Result", "## Acceptance"),
      ".dev/done/other-month.md": card("A card of another month"),
      ".dev/archive/loose-2026-09.md":
        "---\narchived: 2026-10-20\ncards: [earlier]\n---\n\n# Loose cards closed in 2026-09\n\n- `earlier` (closed 2026-09-01): An earlier card\n",
    },
    "older work",
    "2026-08-20T12:00:00Z",
  )
  commit(
    { ".dev/done/old-a.md": card("The first old card") },
    "close old-a",
    "2026-09-10T12:00:00Z",
  )
  mkdirSync(join(root, ".dev", "done"), { recursive: true })
  git(["mv", ".dev/todo/old-b.md", ".dev/done/old-b.md"])
  commit({}, "close old-b", "2026-09-12T12:00:00Z")
  commit(
    {
      ".dev/done/recent.md": card("A recent card"),
      ".dev/todo/needs-old.md": card("Needs the old card")
        .replace("touches: [docs]\n", "touches: [docs]\ndepends_on: [old-a, earlier]\n")
        .replace("## Result", "## Acceptance"),
    },
    "recent work",
  )
  git(["push", "--quiet", "origin", "main"])
  const before = git(["rev-parse", "main"])

  const ran = archive(["loose", "2026-09"])
  expect(ran.status, ran.output).toBe(0)

  const tip = git(["rev-parse", "main"], origin)
  expect(git(["rev-list", "--count", `${before}..${tip}`])).toBe("1")
  expect(git(["rev-parse", "main"])).toBe(tip)
  const summary = git(["show", `${tip}:.dev/archive/loose-2026-09.md`])
  expect(summary).toMatch(
    /^---\narchived: \d{4}-\d{2}-\d{2}\ncards: \[earlier, old-a, old-b\]\n---\n/u,
  )
  expect(summary).toContain("- `earlier` (closed 2026-09-01): An earlier card")
  expect(summary).toContain("- `old-a` (closed 2026-09-10): The first old card")
  expect(summary).toContain("- `old-b` (closed 2026-09-12): The second old card")
  const files = git(["ls-tree", "-r", "--name-only", tip, "--", ".dev/done"]).split("\n")
  expect(files.sort()).toEqual([".dev/done/other-month.md", ".dev/done/recent.md"])

  const after = board()
  expect(after.cards.find((row) => row.id === "needs-old")?.ready).toBe(true)
  expect(
    after.problems.filter((p) => p.kind === "duplicate-id" || p.kind === "unknown-dependency"),
  ).toEqual([])

  const again = archive(["loose", month])
  expect(again.status, again.output).toBe(0)
  expect(git(["rev-parse", "main"], origin)).toBe(tip)
  expect(archive(["loose", "September"]).status).toBe(1)
}, 60_000)

interface Sweep {
  readonly deleted: readonly string[]
  readonly kept: readonly string[]
  readonly stale: readonly string[]
  readonly pruned: readonly string[]
}

test("the sweep deletes merged branches with their clean worktrees, keeps a dirty, open or outside worktree, and lists a stale branch", async () => {
  const ids = [
    "merged-card",
    "dirty-card",
    "open-card",
    "outside-card",
    "gone-card",
    "fresh-card",
    "stale-card",
  ]
  commit(
    Object.fromEntries(
      ids.map((id) => [
        `.dev/${id === "fresh-card" || id === "stale-card" ? "todo" : "done"}/${id}.md`,
        card(id),
      ]),
    ),
    "the ledger",
  )
  const base = git(["rev-parse", "main"])
  const branch = (name: string, date?: string) => {
    git(["checkout", "--quiet", "-b", name, base])
    commit({ [`docs/${name.replaceAll("/", "-")}.md`]: `# ${name}\n` }, `docs: ${name}`, date)
    git(["checkout", "--quiet", "main"])
  }
  const merged = [
    "card/merged-card",
    "card/dirty-card",
    "card/open-card",
    "card/outside-card",
    "card/gone-card",
  ]
  for (const name of [...merged, "integration/land-1", "wip/elsewhere"]) branch(name)
  for (const name of [...merged, "integration/land-1", "wip/elsewhere"]) {
    git(["merge", "--quiet", "--no-ff", "-m", `Merge ${name}`, name])
  }
  git(["branch", "card/fresh-card", base])
  branch("card/stale-card", new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString())
  const trees = `${root}-worktrees`
  for (const id of ["merged-card", "dirty-card", "open-card", "gone-card"]) {
    git(["worktree", "add", "--quiet", join(trees, id), `card/${id}`])
  }
  const outside = join(scratch, "elsewhere", "outside-card")
  git(["worktree", "add", "--quiet", outside, "card/outside-card"])
  write({ "notes.txt": "work in progress\n" }, join(trees, "dirty-card"))
  rmSync(join(trees, "gone-card"), { recursive: true, force: true })
  const session = spawn("sleep", ["60"], { cwd: join(trees, "open-card"), stdio: "ignore" })

  let ran: Ran
  try {
    ran = archive(["--sweep"])
  } finally {
    session.kill()
  }
  expect(ran.status, ran.output).toBe(0)
  const report: Sweep = JSON.parse(ran.output.trim().split("\n").at(-1) ?? "")

  const branches = git(["branch", "--format=%(refname:short)"]).split("\n").sort()
  expect(branches).toEqual([
    "card/dirty-card",
    "card/fresh-card",
    "card/open-card",
    "card/outside-card",
    "card/stale-card",
    "main",
    "wip/elsewhere",
  ])
  expect(existsSync(join(trees, "merged-card"))).toBe(false)
  expect(existsSync(join(trees, "dirty-card", "notes.txt"))).toBe(true)
  expect(existsSync(join(trees, "open-card"))).toBe(true)
  expect(existsSync(outside)).toBe(true)
  expect(git(["worktree", "list", "--porcelain"])).not.toContain("gone-card")
  expect(report).toEqual({
    deleted: ["card/gone-card", "card/merged-card", "integration/land-1"],
    kept: [join(trees, "dirty-card"), join(trees, "open-card"), outside].sort(),
    stale: ["card/stale-card"],
    pruned: [join(trees, "gone-card")],
  })
}, 60_000)
