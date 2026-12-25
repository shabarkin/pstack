import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Config } from "./config"
import { flakes, readResults } from "./junit"
import { leadDir } from "./repo"
import { git, run } from "./step"

const RED_GATES = "red-gates.json"
const KEPT = 10
const UNHANDLED = /Unhandled error between tests/u

const redGate = z.object({ commit: z.string(), passed: z.array(z.string()) })
type RedGate = z.infer<typeof redGate>

export interface Repair {
  readonly commit: string
  readonly files: readonly string[]
  readonly stand: readonly string[]
}

function readRedGates(file: string): readonly RedGate[] {
  if (!existsSync(file)) return []
  try {
    const parsed = z.array(redGate).safeParse(JSON.parse(readFileSync(file, "utf8")))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export interface GateJob {
  readonly results: string | undefined
  readonly red: boolean
  readonly log: string
}

function provenFiles(
  jobs: readonly GateJob[],
  tests: (path: string) => boolean,
): readonly string[] {
  const passed: string[] = []
  const unproven = new Set<string>()
  for (const { results, red, log } of jobs) {
    const read = results === undefined ? undefined : readResults(results)
    if (typeof read !== "object") continue
    const failed = read.last.filter(({ verdict }) => verdict === "failed")
    for (const { file } of [...failed, ...flakes(read)]) unproven.add(file)
    // why: Bun leaves an error outside any test out of its JUnit, so there a file that broke reads as passed
    if (red && (failed.length === 0 || UNHANDLED.test(log))) continue
    passed.push(...read.last.map(({ file }) => file))
  }
  if (![...unproven].every((file) => tests(file))) return []
  return passed.filter((file) => !unproven.has(file))
}

export async function recordRedGate(
  root: string,
  commit: string,
  tests: (path: string) => boolean,
  stood: readonly string[],
  jobs: readonly GateJob[],
): Promise<void> {
  const passed = [...new Set([...stood, ...provenFiles(jobs, tests)])].sort()
  const lead = await leadDir(root)
  const file = join(lead, RED_GATES)
  const others = readRedGates(file).filter((each) => each.commit !== commit)
  mkdirSync(lead, { recursive: true })
  writeFileSync(file, `${JSON.stringify([{ commit, passed }, ...others].slice(0, KEPT))}\n`)
}

export async function repairOf(
  config: Config,
  root: string,
  tip: string,
): Promise<Repair | undefined> {
  const reds = readRedGates(join(await leadDir(root), RED_GATES))
  if (reds.length === 0) return undefined
  const { docs, gate } = config
  const held = (await git(root, ["ls-tree", "-r", "-z", "--name-only", tip])).split("\0")
  const tests = held.filter((path) => path !== "" && gate.tests(path)).sort()
  for (const { commit, passed } of reds) {
    const diff = await run(
      `what changed since ${commit}`,
      ["git", "diff", "--name-only", "--no-renames", "-z", commit, tip],
      { cwd: root, quiet: true },
    )
    if (diff.code !== 0) continue
    const changed = diff.stdout.split("\0").filter((path) => path !== "")
    const apart = (path: string) =>
      gate.tests(path) || (docs.paths.test(path) && !docs.except.test(path))
    if (!changed.every(apart)) continue
    const stand = tests.filter((path) => passed.includes(path) && !changed.includes(path))
    const files = tests.filter((path) => !stand.includes(path))
    return files.length > 0 && stand.length > 0 ? { commit, files, stand } : undefined
  }
  return undefined
}
