import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { parseArgs } from "node:util"

import { parse } from "yaml"
import { z } from "zod"

import { gitNow as git } from "./step"

const STATUSES = ["todo", "blocked", "done"] as const
type Status = (typeof STATUSES)[number]
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 } as const
const HORIZONS = ["Now", "Next", "Later", "Parked"]
const REQUIRED_SECTION: Readonly<Record<Status, string>> = {
  todo: "Acceptance",
  blocked: "Blocked",
  done: "Result",
}
const LANES = 4
const NOW_LIMIT = 2
const OWNER_REVIEW = /Owner's review, \d{4}-\d{2}-\d{2}:/
const NOTHING_SHOWN = /changes nothing the page shows/i
const FILE_PATH =
  /(?:[\w.@{}<>*,-]+\/)+[\w.@{}<>*,-]*\.[A-Za-z]{1,5}\b|(?:^|[\s`'"(])[\w@-]{2,}\.[A-Za-z]{1,5}\b/

const frontSchema = z.looseObject({
  kind: z.enum(["feat", "fix", "refactor", "docs", "test", "chore", "research", "ops"]),
  priority: z.enum(["high", "medium", "low"]),
  touches: z.array(z.string()).default([]),
  depends_on: z.array(z.string()).default([]),
  risk: z.enum(["security", "auth", "data-loss", "concurrency"]).optional(),
  source: z.string().optional(),
})
const archiveSchema = z.looseObject({ cards: z.array(z.string()).min(1) })

export function cardRisk(text: string): string | undefined {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  const front = (() => {
    try {
      return match === null
        ? undefined
        : z.looseObject({ risk: z.unknown() }).safeParse(parse(match[1] ?? ""))
    } catch {
      return undefined
    }
  })()
  if (front?.success !== true) return "its front matter does not read"
  const { risk } = front.data
  return risk === undefined || risk === null || risk === "" ? undefined : String(risk)
}

interface Place {
  readonly dir: string
  readonly feature: string | null
}

interface Card {
  readonly id: string
  readonly path: string
  readonly feature: string | null
  readonly status: Status
  readonly title: string
  readonly kind: string
  readonly priority: keyof typeof PRIORITY_RANK
  readonly touches: readonly string[]
  readonly depends_on: readonly string[]
  readonly source: string | null
  readonly sections: readonly string[]
  readonly waiting_on_screens: string | null
  readonly builds_on_gap: string | null
}

interface Claim {
  readonly branch: string
  readonly age: string
  readonly ahead: number | null
  readonly merged: boolean
  readonly worktree: string | null
}

interface Row extends Card {
  readonly horizon: string
  readonly waiting_on: readonly string[]
  readonly claim: Claim | null
  readonly ready: boolean
}

interface Problem {
  readonly kind: string
  readonly subject: string
  readonly message: string
}

interface Feature {
  readonly name: string
  readonly horizon: string
  readonly plan: boolean
  readonly counts: Readonly<Record<Status, number>>
}

interface Plan {
  readonly path: string
  readonly title: string
}

interface Board {
  readonly base: string
  readonly features: readonly Feature[]
  readonly cards: readonly Row[]
  readonly plans: readonly Plan[]
  readonly lanes: readonly string[]
  readonly problems: readonly Problem[]
}

type Draft = Omit<Board, "plans" | "problems" | "lanes">

function problem(kind: string, subject: string, message: string): Problem {
  return { kind, subject, message }
}

function folders(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

function places(ledger: string): Place[] {
  return [
    { dir: ledger, feature: null },
    ...folders(join(ledger, "features")).map((feature) => ({
      dir: join(ledger, "features", feature),
      feature,
    })),
  ]
}

function markdown(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
}

function title(lines: readonly string[]): string {
  return (
    lines
      .find((line) => line.startsWith("# "))
      ?.slice(2)
      .trim() ?? ""
  )
}

function frontMatter<T>(
  root: string,
  file: string,
  schema: z.ZodType<T>,
): { readonly data: T; readonly body: string } | Problem {
  const path = relative(root, file)
  const text = readFileSync(file, "utf8")
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (match === null) return problem("front-matter", path, `${path}: no front matter`)
  let raw: unknown
  try {
    raw = parse(match[1] ?? "")
  } catch (error) {
    return problem("front-matter", path, `${path}: front matter: ${String(error)}`)
  }
  const front = schema.safeParse(raw)
  if (!front.success) {
    const issues = front.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`)
    return problem("front-matter", path, `${path}: front matter: ${issues.join("; ")}`)
  }
  return { data: front.data, body: text.slice(match[0].length) }
}

function sectionText(lines: readonly string[], name: string): string | null {
  const start = lines.findIndex((line) => line.startsWith("## ") && line.slice(3).trim() === name)
  if (start < 0) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.startsWith("## "))
  return (end < 0 ? rest : rest.slice(0, end)).join(" ").replace(/\s+/g, " ")
}

function screensWait(
  touches: readonly string[],
  lines: readonly string[],
  paths: readonly string[],
): string | null {
  const screens = sectionText(lines, "Screens")
  if (screens === null) {
    const page = paths.find((p) => touches.some((t) => t === p || t.startsWith(`${p}/`)))
    return page === undefined ? null : `touches ${page} and has no ## Screens`
  }
  if (OWNER_REVIEW.test(screens) || NOTHING_SHOWN.test(screens)) return null
  return "its ## Screens has no owner's review line"
}

function buildsOnGap(lines: readonly string[]): string | null {
  const builds = sectionText(lines, "Builds on")
  if (builds === null) return "has no ## Builds on"
  return FILE_PATH.test(builds) ? null : "its ## Builds on names no file path"
}

function readCard(
  root: string,
  place: Place,
  status: Status,
  file: string,
  screens: readonly string[],
): Card | Problem {
  const front = frontMatter(root, file, frontSchema)
  if (!("data" in front)) return front
  const lines = front.body.split("\n")
  return {
    id: basename(file, ".md"),
    path: relative(root, file),
    feature: place.feature,
    status,
    title: title(lines),
    kind: front.data.kind,
    priority: front.data.priority,
    touches: front.data.touches,
    depends_on: front.data.depends_on,
    source: front.data.source ?? null,
    sections: lines.filter((line) => line.startsWith("## ")).map((line) => line.slice(3).trim()),
    waiting_on_screens: status === "todo" ? screensWait(front.data.touches, lines, screens) : null,
    builds_on_gap: status === "todo" ? buildsOnGap(lines) : null,
  }
}

function readCards(
  root: string,
  screens: readonly string[],
): { readonly cards: Card[]; readonly problems: Problem[] } {
  const read = places(join(root, ".dev")).flatMap((place) =>
    STATUSES.flatMap((status) => {
      const dir = join(place.dir, status)
      return markdown(dir).map((name) => readCard(root, place, status, join(dir, name), screens))
    }),
  )
  return {
    cards: read.filter((entry): entry is Card => "id" in entry),
    problems: read.filter((entry): entry is Problem => !("id" in entry)),
  }
}

function readArchive(root: string): { readonly ids: string[]; readonly problems: Problem[] } {
  const dir = join(root, ".dev", "archive")
  const read = markdown(dir).map((name) => frontMatter(root, join(dir, name), archiveSchema))
  return {
    ids: read.flatMap((entry) => ("data" in entry ? entry.data.cards : [])),
    problems: read.filter((entry): entry is Problem => !("data" in entry)),
  }
}

function plans(root: string): Plan[] {
  const dir = join(root, ".dev", "todo", "plans")
  return markdown(dir).map((name) => ({
    path: relative(root, join(dir, name)),
    title: title(readFileSync(join(dir, name), "utf8").split("\n")),
  }))
}

function horizons(root: string): ReadonlyMap<string, string> {
  const file = join(root, "ROADMAP.md")
  const found = new Map<string, string>()
  if (!existsSync(file)) return found
  let heading = ""
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.startsWith("## ")) heading = line.slice(3).trim()
    for (const link of line.matchAll(/\.dev\/features\/([\w.-]+)\//g)) {
      const name = link[1]
      if (name !== undefined && !found.has(name)) found.set(name, heading)
    }
  }
  return found
}

function worktrees(root: string): ReadonlyMap<string, string> {
  const blocks = git(root, ["worktree", "list", "--porcelain"]).out.split("\n\n")
  const pairs = blocks.map((block) => {
    const lines = block.split("\n")
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    const branch = lines
      .find((line) => line.startsWith("branch refs/heads/"))
      ?.slice("branch refs/heads/".length)
    return [branch, path] as const
  })
  return new Map(
    pairs.filter((pair): pair is readonly [string, string] => pair[0] !== undefined && !!pair[1]),
  )
}

function claims(
  root: string,
  base: string | null,
  cards: readonly Card[],
): ReadonlyMap<string, Claim> {
  const format = "--format=%(refname:short)%09%(committerdate:relative)"
  const refs = git(root, ["for-each-ref", format, "refs/heads/card/"]).out
  const trees = worktrees(root)
  const todo = new Set(cards.filter((card) => card.status === "todo").map((card) => card.id))
  const entries = refs
    .split("\n")
    .filter((line) => line !== "")
    .map((line): [string, Claim] => {
      const [branch = "", age = ""] = line.split("\t")
      const id = branch.slice("card/".length)
      const ahead =
        base === null ? null : Number(git(root, ["rev-list", "--count", `${base}..${branch}`]).out)
      const held = base !== null && git(root, ["merge-base", "--is-ancestor", branch, base]).ok
      const merged = held && !todo.has(id)
      const worktree = trees.get(branch) ?? null
      return [id, { branch, age, ahead, merged, worktree }]
    })
  return new Map(entries)
}

export function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function rank(row: Row): readonly [number, number, string] {
  return [PRIORITY_RANK[row.priority], row.feature === null ? 1 : 0, row.id]
}

function byRank(a: Row, b: Row): number {
  const [x, y] = [rank(a), rank(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2])
}

function inView(row: Row, all: boolean): boolean {
  return all || row.feature === null || row.horizon === "Now"
}

function lanes(rows: readonly Row[], all: boolean): string[] {
  const busy = flying(rows).flatMap((row) => row.touches)
  const candidates = rows.filter((r) => r.ready && r.kind !== "ops" && inView(r, all)).sort(byRank)
  const picked = candidates.reduce<readonly Row[]>((taken, row) => {
    const used = [...busy, ...taken.flatMap((t) => t.touches)]
    const free = !row.touches.some((t) => used.some((u) => overlaps(t, u)))
    return taken.length < LANES && free ? [...taken, row] : taken
  }, [])
  return picked.map((row) => row.id)
}

function flying(rows: readonly Row[]): (Row & { readonly claim: Claim })[] {
  return rows.filter(
    (row): row is Row & { readonly claim: Claim } => row.claim !== null && !row.claim.merged,
  )
}

function rows(
  cards: readonly Card[],
  archived: readonly string[],
  roadmap: ReadonlyMap<string, string>,
  owned: ReadonlyMap<string, Claim>,
): Row[] {
  const done = new Set([
    ...archived,
    ...cards.filter((card) => card.status === "done").map((card) => card.id),
  ])
  return cards.map((card) => {
    const waiting_on = card.depends_on.filter((id) => !done.has(id))
    const claim = owned.get(card.id) ?? null
    const horizon = card.feature === null ? "loose" : (roadmap.get(card.feature) ?? "unplaced")
    const open = card.status === "todo" && card.waiting_on_screens === null && claim === null
    const ready = open && waiting_on.length === 0
    return { ...card, horizon, waiting_on, claim, ready }
  })
}

function when(cond: boolean, kind: string, subject: string, message: string): Problem[] {
  return cond ? [problem(kind, subject, message)] : []
}

function cardProblems(row: Row, known: ReadonlySet<string>): Problem[] {
  const section = REQUIRED_SECTION[row.status]
  const at = row.path
  return [
    ...when(row.title === "", "no-title", row.id, `${at}: no "# " title`),
    ...when(
      !row.sections.includes(section),
      "missing-section",
      row.id,
      `${at}: no "## ${section}"`,
    ),
    ...row.depends_on
      .filter((id) => !known.has(id))
      .map((id) => problem("unknown-dependency", row.id, `${at}: depends on unknown card ${id}`)),
    ...when(
      row.builds_on_gap !== null,
      "builds-on-no-file",
      row.id,
      `${at}: ${row.builds_on_gap} (file: symbol, symbol)`,
    ),
  ]
}

function boardProblems(
  board: Draft,
  archived: readonly string[],
  owned: ReadonlyMap<string, Claim>,
): Problem[] {
  const ids = [...board.cards.map((row) => row.id), ...archived]
  const known = new Set(ids)
  const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
  const now = board.features.filter((f) => f.horizon === "Now").length
  return [
    ...twice.map((id) =>
      problem(
        "duplicate-id",
        id,
        `card id ${id} is used more than once: by card files or archive lists`,
      ),
    ),
    ...board.cards.flatMap((row) => cardProblems(row, known)),
    ...board.features.flatMap((f) => [
      ...when(!f.plan, "no-plan", f.name, `feature ${f.name} has no PLAN.md`),
      ...when(
        f.horizon === "unplaced",
        "unplaced-feature",
        f.name,
        `${f.name} is not on ROADMAP.md`,
      ),
    ]),
    ...when(now > NOW_LIMIT, "now-overfull", "ROADMAP.md", `Now holds ${now} features`),
    ...[...owned.entries()].flatMap(([id, claim]) => claimProblems(id, claim, board)),
  ]
}

function claimProblems(id: string, claim: Claim, board: Draft): Problem[] {
  const known = board.cards.some((r) => r.id === id)
  return when(!known, "unknown-claim", id, `${claim.branch} claims no card`)
}

function roadmapProblems(
  roadmap: ReadonlyMap<string, string>,
  features: readonly Feature[],
): Problem[] {
  return [...roadmap.keys()]
    .filter((name) => !features.some((f) => f.name === name))
    .map((name) => problem("unknown-feature", name, `ROADMAP.md names no live feature ${name}`))
}

function features(
  cards: readonly Row[],
  root: string,
  roadmap: ReadonlyMap<string, string>,
): Feature[] {
  return places(join(root, ".dev"))
    .filter((place): place is Place & { readonly feature: string } => place.feature !== null)
    .map((place) => {
      const own = cards.filter((row) => row.feature === place.feature)
      const count = (status: Status) => own.filter((row) => row.status === status).length
      return {
        name: place.feature,
        horizon: roadmap.get(place.feature) ?? "unplaced",
        plan: existsSync(join(place.dir, "PLAN.md")),
        counts: { todo: count("todo"), blocked: count("blocked"), done: count("done") },
      }
    })
    .sort((a, b) => horizonRank(a.horizon) - horizonRank(b.horizon) || a.name.localeCompare(b.name))
}

function horizonRank(horizon: string): number {
  const index = HORIZONS.indexOf(horizon)
  return index < 0 ? HORIZONS.length : index
}

function board(root: string, base: string, all: boolean, screens: readonly string[]): Board {
  const baseOk = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok
  const read = readCards(root, screens)
  const owned = claims(root, baseOk ? base : null, read.cards)
  const roadmap = horizons(root)
  const archive = readArchive(root)
  const cards = rows(read.cards, archive.ids, roadmap, owned)
  const partial = { base, features: features(cards, root, roadmap), cards }
  const problems = [
    ...(baseOk ? [] : [problem("base-missing", base, `base branch ${base} does not exist`)]),
    ...read.problems,
    ...archive.problems,
    ...boardProblems(partial, archive.ids, owned),
    ...roadmapProblems(roadmap, partial.features),
  ]
  return { ...partial, plans: plans(root), lanes: lanes(cards, all), problems }
}

function cardLine(row: Row): string {
  const where = row.feature === null ? row.id : `${row.feature}/${row.id}`
  const owner = row.kind === "ops" ? " (owner)" : ""
  return `  ${row.priority.padEnd(6)} ${`${row.kind}${owner}`.padEnd(14)} ${where}  ${row.touches.join(", ")}`
}

function section(title: string, lines: readonly string[]): string[] {
  return [title, ...(lines.length === 0 ? ["  none"] : lines), ""]
}

function render(b: Board, all: boolean): string {
  const inFlight = flying(b.cards)
  const ready = b.cards.filter((row) => row.ready).sort(byRank)
  const shown = ready.filter((row) => inView(row, all))
  const hidden = ready.length - shown.length
  return [
    `Board (base ${b.base})`,
    "",
    ...section(
      "Features",
      b.features.map((f) => {
        const flying = inFlight.filter((row) => row.feature === f.name).length
        const total = f.counts.todo + f.counts.blocked + f.counts.done
        return `  ${f.horizon.padEnd(8)} ${f.name.padEnd(24)} ${f.counts.done}/${total} done, ${f.counts.blocked} blocked, ${flying} in flight`
      }),
    ),
    ...section("Ready", [
      ...shown.map(cardLine),
      ...(hidden > 0 ? [`  (${hidden} more ready in features not in Now: --all)`] : []),
    ]),
    ...section("Next lanes", b.lanes.length === 0 ? [] : [`  ${b.lanes.join(", ")}`]),
    ...section(
      "In flight",
      inFlight.map(({ claim }) => {
        const where = claim.worktree === null ? "" : `, ${claim.worktree}`
        return `  ${claim.branch}  ${claim.ahead ?? "?"} ahead, ${claim.age}${where}`
      }),
    ),
    ...section(
      "Waiting",
      b.cards
        .filter((row) => row.status === "todo" && row.waiting_on.length > 0)
        .map((row) => `  ${row.id}  on ${row.waiting_on.join(", ")}`),
    ),
    ...section(
      "Waiting on screens",
      b.cards
        .filter((row) => row.waiting_on_screens !== null)
        .map((row) => `  ${row.id}  ${row.waiting_on_screens}`),
    ),
    ...section(
      "Blocked",
      b.cards.filter((row) => row.status === "blocked").map((row) => `  ${row.path}`),
    ),
    ...section(
      "Plans to shape",
      b.plans.map((p) => `  ${p.path}  ${p.title}`),
    ),
    ...section(
      "Problems",
      b.problems.map((p) => `  ${p.message}`),
    ),
  ].join("\n")
}

export async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      base: { type: "string", default: "main" },
      root: { type: "string" },
      screens: { type: "string", multiple: true, default: [] },
    },
  })
  const root = values.root ?? git(process.cwd(), ["rev-parse", "--show-toplevel"]).out
  if (root === "") throw new Error("board: not inside a git repository; pass --root <dir>")
  const result = board(root, values.base, values.all, values.screens)
  process.stdout.write(
    values.json ? `${JSON.stringify(result, null, 2)}\n` : `${render(result, values.all)}\n`,
  )
}

if (import.meta.main) await main()
