import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Config } from "./config"
import { readLock } from "./file-lock"
import { GATE_LOCK, leadDir, lockPath } from "./repo"
import { fail, git, run, say } from "./step"

export const GATE = "gate"
const GATES = "gates.jsonl"
const laneLine = z.object({
  at: z.string(),
  commit: z.string(),
  tree: z.string(),
  lane: z.string(),
  passed: z.boolean(),
  paths: z.string().optional(),
})
const wholeGate = z
  .object({
    at: z.string(),
    commit: z.string(),
    passed: z.boolean(),
    tree: z.undefined(),
    lane: z.undefined(),
  })
  .transform(({ at, commit, passed }) => ({
    at,
    commit,
    tree: undefined,
    lane: GATE,
    passed,
    paths: undefined,
  }))
const gateLine = z.union([laneLine, wholeGate])
type GateLine = z.infer<typeof gateLine>

export interface LaneResult {
  readonly lane: string
  readonly passed: boolean
}

type Lanes = Config["lanes"]

async function pathsHash(root: string, commit: string, paths: RegExp): Promise<string> {
  const listed = await git(root, ["ls-tree", "-r", "-z", "--full-tree", commit])
  const lines = listed
    .split("\0")
    .map((line) => [line.slice(line.indexOf("\t") + 1), line.split(/\s/u)[2] ?? ""] as const)
    .filter(([path]) => paths.test(path))
    .map(([path, blob]) => `${path} ${blob}\n`)
    .sort()
  return createHash("sha256").update(lines.join("")).digest("hex")
}

const treeOf = (root: string, commit: string): Promise<string> =>
  git(root, ["rev-parse", "--verify", `${commit}^{tree}`])

function gateLines(lead: string, lanes: Lanes): readonly GateLine[] {
  const file = join(lead, GATES)
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : []
  const kept = (lane: string) => lane === GATE || lanes.some(({ name }) => name === lane)
  return lines.flatMap((line) => {
    try {
      const parsed = gateLine.safeParse(JSON.parse(line))
      return parsed.success && kept(parsed.data.lane) ? [parsed.data] : []
    } catch {
      return []
    }
  })
}

function newest(lines: readonly GateLine[]): ReadonlyMap<string, GateLine> {
  return new Map(lines.map((line) => [line.lane, line]))
}

export const standIn = (line: GateLine): string => `${GATES} ${line.lane} ${line.commit}`

export async function passedLanes(
  root: string,
  commit: string,
  lanes: Lanes,
): Promise<ReadonlyMap<string, GateLine>> {
  const lines = gateLines(await leadDir(root), lanes)
  const tree = await treeOf(root, commit)
  const atTree = newest(lines.filter((line) => line.tree === tree && line.lane === GATE))
  const atPaths = await Promise.all(
    lanes.map(async ({ name, paths }) => {
      const hash = await pathsHash(root, commit, paths)
      return newest(lines.filter((line) => line.lane === name && line.paths === hash))
    }),
  )
  const held = [atTree, ...atPaths].flatMap((each) => [...each])
  return new Map(held.filter(([, line]) => line.passed))
}

export async function writeLanes(
  root: string,
  commit: string,
  results: readonly LaneResult[],
  lanes: Lanes,
): Promise<void> {
  if (results.length === 0) return
  const lead = await leadDir(root)
  mkdirSync(lead, { recursive: true })
  const tree = await treeOf(root, commit)
  const at = new Date().toISOString()
  const lines: GateLine[] = []
  for (const { lane, passed } of results) {
    const paths = lanes.find(({ name }) => name === lane)?.paths
    const hash = paths === undefined ? {} : { paths: await pathsHash(root, commit, paths) }
    lines.push({ at, commit, tree, lane, passed, ...hash })
  }
  appendFileSync(join(lead, GATES), lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
}

export async function trustedGate(
  root: string,
  main: string,
  fast: boolean,
  lanes: Lanes,
): Promise<void> {
  const lock = await lockPath(root, GATE_LOCK)
  if (readLock(lock)?.stale === false) {
    fail(
      `refused: main's gate after a fast landing is running (${GATE_LOCK}); land once it has ended green`,
    )
  }
  const lines = gateLines(await leadDir(root), lanes)
  const commits = [...new Set([...lines].reverse().map((line) => line.commit))]
  for (const commit of commits) {
    const held = await run(
      `${commit} in main`,
      ["git", "merge-base", "--is-ancestor", commit, main],
      { cwd: root, quiet: true },
    )
    if (held.code !== 0) continue
    const red = [...newest(lines.filter((each) => each.commit === commit)).values()]
      .filter((each) => !each.passed)
      .map((each) => each.lane)
    if (red.length === 0) return
    const why = `main's last gate, at ${commit.slice(0, 10)}, failed: ${red.join(", ")} did not pass`
    if (fast) fail(`refused: ${why}; land a fix or a revert through a full landing first`)
    say(`${why}; this landing's lanes make main green again when they pass`)
    return
  }
}
