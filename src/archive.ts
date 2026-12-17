import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, relative } from "node:path"

import { parse } from "yaml"

import { ledgerCommits } from "./ledger"
import { loadConfig } from "./config"
import { type Check, checkOf } from "./push"
import { type Board, readBoard } from "./ready"
import { ancestor, hold, MERGE_LOCK, repositoryRoot, sibling, worktrees } from "./repo"
import { fail, git, run, say } from "./step"

const USAGE = "usage: archive feature <name> | loose <yyyy-mm> | --sweep"
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/u
const BRANCH_PREFIXES = ["card/", "integration/", "shape/", "chore/", "research/"] as const
const LOOSE_AGE_MS = 30 * 24 * 60 * 60_000
const STALE_MS = 7 * 24 * 60 * 60_000
const KEPT_BEFORE = ["Goal", "Decisions"]
const KEPT_AFTER = ["Exit criteria", "Won't do"]

interface Verdict {
  readonly name: string
  readonly lacks: readonly string[]
}

const today = (): string => new Date().toISOString().slice(0, 10)

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

function sectionLines(lines: readonly string[], name: string): string[] {
  const start = lines.findIndex((line) => line.startsWith("## ") && line.slice(3).trim() === name)
  if (start < 0) return []
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  return lines.slice(start + 1, end < 0 ? lines.length : end)
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

function verdicts(tree: string, board: Board): Verdict[] {
  return board.features.map((feature) => {
    const { todo, blocked, done } = feature.counts
    const open = todo + blocked
    const lacks: string[] = []
    if (open > 0) lacks.push(`${plural(open, "card")} not done`)
    else if (done === 0) lacks.push("no card done")
    if (!existsSync(join(tree, ".dev", "features", feature.name, "PLAN.md")))
      lacks.push("no PLAN.md")
    if (existsSync(join(tree, ".dev", "archive", `${feature.name}.md`)))
      lacks.push(`.dev/archive/${feature.name}.md exists`)
    return { name: feature.name, lacks }
  })
}

function roadmap(text: string, name: string): string {
  const lines = text.split("\n")
  const folder = `.dev/features/${name}/`
  const start = lines.findIndex((line) => line.startsWith("- ") && line.includes(folder))
  let entry = ""
  if (start >= 0) {
    let end = start + 1
    while (end < lines.length && /^\s+\S/u.test(lines[end] ?? "")) end += 1
    entry = lines
      .slice(start, end)
      .map((line) => line.trim())
      .join(" ")
    lines.splice(start, end - start)
  }
  const summary = `.dev/archive/${name}.md`
  const linked = new RegExp(`\\.dev/features/${escape(name)}/(?:PLAN\\.md)?`, "gu")
  const rest = lines.map((line) => line.replace(linked, summary))
  const label = /\*\*(.+?)\*\*/u.exec(entry)?.[1] ?? name
  const after = entry.replace(/^-\s.*?\]\([^)]*\)\)\.?\s*/u, "")
  const sentence = /^.*?\.(?=\s|$)/u.exec(after)?.[0] ?? (after || "archived.")
  const line = `- [${label}](${summary}): ${sentence}`
  const done = rest.indexOf("## Done")
  if (done < 0) return `${rest.join("\n").trimEnd()}\n\n## Done\n\n${line}\n`
  const next = rest.findIndex((each, index) => index > done && each.startsWith("## "))
  let at = next < 0 ? rest.length : next
  while (at > done + 1 && (rest[at - 1] ?? "").trim() === "") at -= 1
  const added = at === done + 1 ? ["", line] : [line]
  return [...rest.slice(0, at), ...added, ...rest.slice(at)].join("\n")
}

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md"))
    .map((path) => join(dir, path))
}

function move(tree: string, name: string, cards: readonly string[]): void {
  const folder = join(tree, ".dev", "features", name)
  const plan = readFileSync(join(folder, "PLAN.md"), "utf8")
  mkdirSync(join(tree, ".dev", "archive"), { recursive: true })
  const front = `---\narchived: ${today()}\ncards: [${cards.join(", ")}]\n---\n\n`
  writeFileSync(join(tree, ".dev", "archive", `${name}.md`), `${front}${plan}`)
  rmSync(folder, { recursive: true, force: true })
  const map = join(tree, "ROADMAP.md")
  if (existsSync(map)) writeFileSync(map, roadmap(readFileSync(map, "utf8"), name))
  const link = new RegExp(
    `\\[[^\\]\\n]*\\]\\([^)\\s]*features/${escape(name)}/(?:todo|blocked|done)/([\\w.-]+)\\.md\\)`,
    "gu",
  )
  const archive = join(tree, ".dev", "archive")
  for (const file of markdownFiles(join(tree, ".dev"))) {
    if (!relative(archive, file).startsWith("..")) continue
    const text = readFileSync(file, "utf8")
    const changed = text.replace(link, (_, id: string) => `\`${id}\``)
    if (changed !== text) writeFileSync(file, changed)
  }
}

function cut(tree: string, name: string, cards: number, followUps: readonly string[]): void {
  const path = join(tree, ".dev", "archive", `${name}.md`)
  const text = readFileSync(path, "utf8")
  const front = /^---\n[\s\S]*?\n---\n/u.exec(text)?.[0] ?? ""
  const lines = text.slice(front.length).split("\n")
  const title = lines.find((line) => line.startsWith("# ")) ?? `# ${name}`
  const kept = (names: readonly string[]) =>
    names.flatMap((section) => {
      const body = sectionLines(lines, section)
      return body.length === 0 ? [] : [`## ${section}`, ...body]
    })
  const built = [
    "## Built",
    "",
    `${plural(cards, "card")}, the front matter's \`cards\`: \`git log --grep 'Card: <id>'\` finds a card's commits, and \`git log --follow\` of this file the whole plan.`,
    "",
  ]
  const follow = [
    "## Follow-ups",
    "",
    ...(followUps.length === 0
      ? ["None filed."]
      : [`Filed as cards: ${followUps.map((id) => `\`${id}\``).join(", ")}.`]),
    "",
  ]
  const body = [title, "", ...kept(KEPT_BEFORE), ...built, ...kept(KEPT_AFTER), ...follow]
  writeFileSync(
    path,
    `${front}\n${body
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trimEnd()}\n`,
  )
}

export async function archiveFeatures(
  root: string,
  check: Check,
  only?: string,
): Promise<readonly string[]> {
  const archived: string[] = []
  await ledgerCommits(root, check, async (tree, commit) => {
    const board = await readBoard(tree)
    const all = verdicts(tree, board)
    const chosen =
      only === undefined
        ? all.filter((v) => v.lacks.length === 0)
        : all.filter((v) => v.name === only)
    if (only !== undefined) {
      const verdict = chosen[0]
      if (verdict === undefined) fail(`no feature ${only} at origin's main`)
      if (verdict.lacks.length > 0) fail(`${only} is not archived: ${verdict.lacks.join("; ")}`)
    }
    for (const { name } of chosen) {
      const cards = board.cards
        .filter((card) => card.feature === name)
        .map((card) => card.id)
        .sort()
      const followUps = board.cards
        .filter((card) => card.feature !== name && card.status !== "done" && card.source === name)
        .map((card) => card.id)
        .sort()
      move(tree, name, cards)
      await commit(`chore(dev): archive ${name}`)
      cut(tree, name, cards.length, followUps)
      await commit(`chore(dev): cut ${name}'s archive to its summary`)
      say(`archived ${name}: ${plural(cards.length, "card")}`)
      archived.push(name)
    }
  })
  return archived
}

function rolledUp(path: string): Map<string, string> {
  const found = new Map<string, string>()
  if (!existsSync(path)) return found
  const text = readFileSync(path, "utf8")
  const front = /^---\n([\s\S]*?)\n---\n/u.exec(text)
  const cards: unknown = front === null ? undefined : parse(front[1] ?? "")?.cards
  for (const id of Array.isArray(cards) ? cards : []) found.set(String(id), `- \`${String(id)}\``)
  for (const line of text.split("\n")) {
    const id = /^- `([^`]+)`/u.exec(line)?.[1]
    if (id !== undefined) found.set(id, line)
  }
  return found
}

export async function rollUpLoose(
  root: string,
  check: Check,
  month: string,
): Promise<readonly string[]> {
  const rolled: string[] = []
  await ledgerCommits(root, check, async (tree, commit) => {
    const loose = (await readBoard(tree)).cards.filter(
      (card) => card.feature === null && card.status === "done",
    )
    const lines = new Map<string, string>()
    for (const card of loose) {
      const path = `.dev/done/${card.id}.md`
      const closed = await git(tree, ["log", "-1", "--diff-filter=A", "--format=%cI", "--", path])
      if (closed.slice(0, 7) !== month || Date.now() - Date.parse(closed) <= LOOSE_AGE_MS) continue
      lines.set(card.id, `- \`${card.id}\` (closed ${closed.slice(0, 10)}): ${card.title}`)
      rmSync(join(tree, path))
      rolled.push(card.id)
    }
    if (rolled.length === 0) return
    const path = join(tree, ".dev", "archive", `loose-${month}.md`)
    const all = new Map([...rolledUp(path), ...lines])
    const ids = [...all.keys()].sort()
    const text = [
      "---",
      `archived: ${today()}`,
      `cards: [${ids.join(", ")}]`,
      "---",
      "",
      `# Loose cards closed in ${month}`,
      "",
      "Each card's text is in history: `git log --grep 'Card: <id>'` finds its commits, and",
      "`git log -- .dev/done/<id>.md` its file.",
      "",
      ...ids.map((id) => all.get(id) ?? `- \`${id}\``),
      "",
    ]
    mkdirSync(join(tree, ".dev", "archive"), { recursive: true })
    writeFileSync(path, text.join("\n"))
    await commit(`chore(dev): roll up the loose cards closed in ${month}`)
    say(`rolled up ${plural(rolled.length, "loose card")} closed in ${month}`)
  })
  if (rolled.length === 0) say(`no loose card closed in ${month} more than 30 days ago`)
  return rolled
}

export interface Swept {
  readonly deleted: readonly string[]
  readonly kept: readonly string[]
  readonly stale: readonly string[]
  readonly pruned: readonly string[]
}

async function openFolders(root: string): Promise<readonly string[] | undefined> {
  try {
    const ran = await run("the processes' folders", ["lsof", "-d", "cwd", "-F", "n"], {
      cwd: root,
      quiet: true,
    })
    const folders = ran.stdout
      .split("\n")
      .filter((line) => line.startsWith("n/"))
      .map((line) => line.slice(1))
    return folders.length > 0 ? folders : undefined
  } catch {
    return undefined
  }
}

async function keepTree(
  path: string,
  folder: string,
  open: readonly string[] | undefined,
): Promise<string | undefined> {
  if (!path.startsWith(folder)) return `outside ${folder}`
  if ((await git(path, ["status", "--porcelain"])).length > 0) return "it has changes"
  if (open === undefined) return "lsof cannot tell whether a session has it open"
  const real = realpathSync(path)
  if (open.some((dir) => dir === real || dir.startsWith(`${real}/`))) return "a session has it open"
  return undefined
}

export async function sweep(root: string): Promise<Swept> {
  const release = await hold(root, MERGE_LOCK, true)
  try {
    const listed = async () => (await worktrees(root)).map((tree) => tree.path)
    const before = await listed()
    await git(root, ["worktree", "prune"])
    const after = new Set(await listed())
    const pruned = before.filter((path) => !after.has(path)).sort()
    for (const path of pruned) say(`pruned the worktree ${path}: its folder is gone`)

    const open = new Set(
      (await readBoard(root)).cards
        .filter((card) => card.status === "todo" || card.status === "blocked")
        .map((card) => card.id),
    )
    const main = await git(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"])
    const folder = await sibling(root, "")
    const trees = await worktrees(root)
    const folders = await openFolders(root)
    const format = "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)"
    const refs = (await git(root, ["for-each-ref", format, "refs/heads/"]))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.split("\t"))
    const deleted: string[] = []
    const kept: string[] = []
    const stale: string[] = []
    for (const [branch = "", tip = "", date = "0"] of refs) {
      if (branch === "main") continue
      const named = BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix))
      const merged =
        named &&
        tip !== main &&
        !(branch.startsWith("card/") && open.has(branch.slice("card/".length))) &&
        (await ancestor(root, tip, main))
      const tree = trees.find((each) => each.branch === branch)
      const why =
        merged && tree !== undefined ? await keepTree(tree.path, folder, folders) : undefined
      if (merged && tree !== undefined && why !== undefined) {
        say(`kept ${tree.path} and ${branch}: ${why}`)
        kept.push(tree.path)
      } else if (merged) {
        if (tree !== undefined) {
          await git(root, ["worktree", "remove", tree.path])
          say(`removed the worktree ${tree.path}`)
        }
        await git(root, ["branch", "--quiet", "-D", branch])
        say(`deleted ${branch}, which main has merged`)
        deleted.push(branch)
        continue
      }
      if (Date.now() - Number(date) * 1000 > STALE_MS) {
        say(`stale: ${branch} has had no commit for more than 7 days, for dev-lead`)
        stale.push(branch)
      }
    }
    return { deleted: deleted.sort(), kept: kept.sort(), stale: stale.sort(), pruned }
  } finally {
    release()
  }
}

export async function cli(check: Check): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  const root = await repositoryRoot()
  if (command === "feature" && rest.length === 1 && rest[0] !== undefined) {
    await archiveFeatures(root, check, rest[0])
    return
  }
  if (command === "--sweep" && rest.length === 0) {
    console.log(JSON.stringify(await sweep(root)))
    return
  }
  if (command === "loose" && rest.length === 1 && MONTH.test(rest[0] ?? "")) {
    await rollUpLoose(root, check, rest[0] ?? "")
    return
  }
  fail(USAGE)
}

export async function main(): Promise<void> {
  await cli(checkOf(loadConfig(await repositoryRoot())))
}
