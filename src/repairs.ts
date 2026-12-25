import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Config } from "./config"
import { flakes, readResults } from "./junit"
import { leadDir } from "./repo"
import { git, run } from "./step"

const RED_GATES = "red-gates.json"
const KEPT = 10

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

function passedFiles(folder: string, red: boolean): readonly string[] {
  const read = readResults(folder)
  if (typeof read !== "object") return []
  const unproven = new Set(
    [...read.last.filter(({ verdict }) => verdict === "failed"), ...flakes(read)].map(
      ({ file }) => file,
    ),
  )
  // why: a red job whose JUnit names no failure died or judged by a rule of its own, so none of its files is proven
  if (red && unproven.size === 0) return []
  return [...new Set(read.last.map(({ file }) => file))].filter((file) => !unproven.has(file))
}

export async function recordRedGate(
  root: string,
  commit: string,
  stood: readonly string[],
  ran: readonly { readonly results: string | undefined; readonly red: boolean }[],
): Promise<void> {
  const proven = ran.flatMap(({ results, red }) =>
    results === undefined ? [] : passedFiles(results, red),
  )
  const passed = [...new Set([...stood, ...proven])].sort()
  if (passed.length === 0) return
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
    if (files.length > 0 && stand.length > 0) return { commit, files, stand }
  }
  return undefined
}
