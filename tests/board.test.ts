import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")
const PAGE = "web/app"

interface BoardJson {
  readonly lanes: readonly string[]
  readonly plans: readonly { readonly path: string; readonly title: string }[]
  readonly cards: readonly {
    readonly id: string
    readonly status: string
    readonly ready: boolean
    readonly waiting_on: readonly string[]
    readonly waiting_on_screens: string | null
    readonly claim: { readonly ahead: number | null; readonly merged: boolean } | null
  }[]
  readonly problems: readonly { readonly kind: string; readonly subject: string }[]
}

interface CardSpec {
  readonly touches: string
  readonly depends?: string
  readonly kind?: string
  readonly priority?: string
  readonly section?: string
  readonly screens?: string
  readonly risk?: string
  readonly builds?: string | null
}

let scratch: string
let root: string
let env: Record<string, string>

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "board-"))
  root = join(scratch, "repo")
  mkdirSync(root)
  const gitConfig = join(scratch, "gitconfig")
  writeFileSync(gitConfig, "[user]\n  name = test\n  email = test@localhost\n")
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )
  env = {
    ...Object.fromEntries(inherited),
    HOME: scratch,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  }
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function git(...args: string[]): void {
  const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

function card(path: string, spec: CardSpec): void {
  const front = [
    `kind: ${spec.kind ?? "fix"}`,
    `priority: ${spec.priority ?? "medium"}`,
    `touches: [${spec.touches}]`,
    `depends_on: [${spec.depends ?? ""}]`,
    ...(spec.risk === undefined ? [] : [`risk: ${spec.risk}`]),
  ]
  const screens = spec.screens === undefined ? "" : `\n## Screens\n\n${spec.screens}\n`
  const text = spec.builds === undefined ? "`scripts/x.ts: f`" : spec.builds
  const builds = text === null ? "" : `## Builds on\n\n${text}\n\n`
  const problem = "## Problem\n\nIn `scripts/y.ts`.\n\n"
  const body = `# A card\n\n${problem}${builds}## ${spec.section ?? "Acceptance"}\n\n- it works\n${screens}`
  write(path, `---\n${front.join("\n")}\n---\n\n${body}`)
}

function ledger(): void {
  write(
    "ROADMAP.md",
    "## Now\n\n- [alpha](.dev/features/alpha/PLAN.md)\n\n## Later\n\n- [beta](.dev/features/beta/PLAN.md)\n",
  )
  write(".dev/features/alpha/PLAN.md", "# Alpha\n")
  write(".dev/features/beta/PLAN.md", "# Beta\n")
  const alpha = ".dev/features/alpha"
  card(`${alpha}/done/base-card.md`, {
    touches: "docs",
    section: "Result",
    builds: "The board's problems list.",
  })
  card(`${alpha}/todo/next-card.md`, {
    touches: "src/engine",
    depends: "base-card",
    priority: "high",
  })
  card(`${alpha}/todo/same-place.md`, { touches: "src/engine/core", builds: null })
  card(`${alpha}/todo/later-card.md`, { touches: "src/cli", depends: "next-card" })
  card(`${alpha}/todo/claimed-card.md`, { touches: "lib" })
  card(`${alpha}/todo/near-claimed.md`, { touches: "lib/core", builds: "`GUIDELINES.md`: Tests" })
  card(`${alpha}/todo/fresh-claim.md`, { touches: "src/store" })
  card(`${alpha}/todo/near-fresh.md`, { touches: "src/store/core" })
  card(`${alpha}/todo/owner-run.md`, { touches: "e2e/live", kind: "ops", priority: "high" })
  card(".dev/features/beta/todo/beta-card.md", { touches: "plugins" })
  card(".dev/features/gamma/todo/gamma-card.md", { touches: "tools" })
  card(".dev/todo/loose-fix.md", { touches: "scripts", risk: "security" })
  card(".dev/todo/misspelled-risk.md", { touches: "docs", risk: "securty" })
  card(".dev/todo/broken.md", {
    touches: "deploy",
    depends: "nowhere",
    builds: "The board's problems list, e.g. its checks.",
  })
  card(".dev/blocked/later-card.md", { touches: "src/cli", section: "Blocked", builds: null })
  write(".dev/todo/plans/long-plan.md", "# A long plan\n\n## Context\n\nMore than one card.\n")
  card(".dev/features/beta/todo/after-delta.md", { touches: "deploy", depends: "delta-card" })
  write(".dev/archive/delta.md", "---\narchived: 2026-10-01\ncards: [delta-card, base-card]\n---\n")
  write(".dev/archive/no-front.md", "# Epsilon\n")
  write(".dev/archive/no-cards.md", "---\narchived: 2026-10-01\n---\n# Zeta\n")
  git("init", "--quiet", "--initial-branch", "main")
  git("add", "-A")
  git("commit", "--quiet", "-m", "ledger")
}

function board(base?: string): BoardJson {
  const flags = base === undefined ? [] : ["--base", base]
  const result = spawnSync(
    process.execPath,
    [PSTACK, "board", "--json", "--screens", PAGE, ...flags],
    {
      cwd: root,
      env,
      encoding: "utf8",
    },
  )
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout)
}

test("ready cards, claims, lanes and problems", () => {
  ledger()
  git("branch", "card/base-card")
  git("branch", "card/fresh-claim")
  git("checkout", "--quiet", "-b", "card/claimed-card")
  git("commit", "--quiet", "--allow-empty", "-m", "work")
  git("checkout", "--quiet", "main")

  const b = board()
  const row = (id: string) => b.cards.find((r) => r.id === id && r.status === "todo")

  expect(
    b.cards
      .filter((r) => r.ready)
      .map((r) => r.id)
      .sort(),
  ).toEqual([
    "after-delta",
    "beta-card",
    "gamma-card",
    "loose-fix",
    "near-claimed",
    "near-fresh",
    "next-card",
    "owner-run",
    "same-place",
  ])
  expect(row("later-card")?.waiting_on).toEqual(["next-card"])
  expect(row("broken")?.waiting_on).toEqual(["nowhere"])
  expect(row("claimed-card")?.claim).toMatchObject({ ahead: 1, merged: false })
  expect(row("fresh-claim")?.claim).toMatchObject({ ahead: 0, merged: false })
  expect(b.cards.find((r) => r.id === "base-card")?.claim).toMatchObject({ merged: true })

  expect(b.lanes).toEqual(["next-card", "loose-fix"])

  const problems = b.problems.map((p) => `${p.kind} ${p.subject}`)
  expect(problems).toContain("front-matter .dev/todo/misspelled-risk.md")
  expect(problems).toContain("unknown-dependency broken")
  expect(problems.filter((p) => p.startsWith("builds-on-no-file")).sort()).toEqual([
    "builds-on-no-file broken",
    "builds-on-no-file same-place",
  ])
  expect(problems).toContain("duplicate-id later-card")
  expect(problems).toContain("no-plan gamma")
  expect(problems).toContain("unplaced-feature gamma")
  expect(b.problems.filter((p) => p.subject === "fresh-claim")).toEqual([])
  expect(problems).toContain("duplicate-id base-card")
  expect(problems).toContain("front-matter .dev/archive/no-front.md")
  expect(problems).toContain("front-matter .dev/archive/no-cards.md")
  expect(b.cards.some((r) => r.id === "delta-card")).toBe(false)

  expect(b.plans).toEqual([{ path: ".dev/todo/plans/long-plan.md", title: "A long plan" }])
  expect(b.cards.some((r) => r.id === "long-plan")).toBe(false)
  expect(problems.filter((p) => p.includes("long-plan"))).toEqual([])
})

test("a missing base is a problem, and the text board still prints", () => {
  ledger()
  expect(board("no-such-branch").problems).toContainEqual(
    expect.objectContaining({ kind: "base-missing" }),
  )
  const text = spawnSync(process.execPath, [PSTACK, "board", "--base", "no-such-branch"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  expect(text.status).toBe(0)
  expect(text.stdout).toContain("next-card")
})

test("a card that touches a screens path waits on screens until the owner has reviewed them", () => {
  write("ROADMAP.md", "## Now\n\n- [alpha](.dev/features/alpha/PLAN.md)\n")
  write(".dev/features/alpha/PLAN.md", "# Alpha\n")
  const web = PAGE
  card(".dev/todo/no-screens.md", { touches: `${web}/pages` })
  card(".dev/todo/unreviewed.md", {
    touches: web,
    screens: "`screens/a.html`; the build waits for the owner's review line.",
  })
  card(".dev/todo/off-web-unreviewed.md", { touches: "src/contract", screens: "`a.html`." })
  card(".dev/todo/reviewed.md", {
    touches: web,
    screens: '`screens/a.html`. Owner\'s review,\n2026-11-15: approved ("looks right").',
  })
  card(".dev/todo/nothing-shown.md", {
    touches: web,
    screens: "This card changes nothing the page\nshows.",
  })
  card(".dev/done/old-page.md", { touches: web, section: "Result" })
  git("init", "--quiet", "--initial-branch", "main")
  git("add", "-A")
  git("commit", "--quiet", "-m", "ledger")

  const b = board()
  const reasons = Object.fromEntries(b.cards.map((r) => [r.id, r.waiting_on_screens]))
  expect(reasons).toEqual({
    "no-screens": `touches ${web} and has no ## Screens`,
    unreviewed: "its ## Screens has no owner's review line",
    "off-web-unreviewed": "its ## Screens has no owner's review line",
    reviewed: null,
    "nothing-shown": null,
    "old-page": null,
  })
  expect(
    b.cards
      .filter((r) => r.ready)
      .map((r) => r.id)
      .sort(),
  ).toEqual(["nothing-shown", "reviewed"])
})
