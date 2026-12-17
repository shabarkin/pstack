import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import { flakes, readResults } from "./junit"
import { leadDir } from "./repo"
import { git, say } from "./step"

export const FLAKES = "flakes.jsonl"
const FLAKE_DAYS = 7

const flake = z.object({
  at: z.string(),
  commit: z.string(),
  tree: z.string(),
  lane: z.string(),
  file: z.string(),
  test: z.string(),
})
type Flake = z.infer<typeof flake>

function readFlakes(file: string): Flake[] {
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  return text.split("\n").flatMap((line) => {
    try {
      const parsed = flake.safeParse(JSON.parse(line))
      return parsed.success ? [parsed.data] : []
    } catch {
      return []
    }
  })
}

export async function recordFlakes(
  root: string,
  commit: string,
  lanes: readonly { readonly name: string; readonly results: string | undefined }[],
): Promise<void> {
  const found = lanes.flatMap(({ name, results }) => {
    const read = results === undefined ? undefined : readResults(results)
    return typeof read === "object"
      ? flakes(read).map(({ file, name: test }) => ({ lane: name, file, test }))
      : []
  })
  if (found.length === 0) return
  const files = [...new Set(found.map(({ file }) => file))]
  const held = new Set(
    (await git(root, ["ls-tree", "-r", "--name-only", commit, "--", ...files])).split("\n"),
  )
  const flaky = found.filter(({ file }) => held.has(file))
  if (flaky.length === 0) return
  const folder = await leadDir(root)
  const file = join(folder, FLAKES)
  const earlier = readFlakes(file)
  const tree = await git(root, ["rev-parse", "--verify", `${commit}^{tree}`])
  const now = new Date()
  const since = now.getTime() - FLAKE_DAYS * 86_400_000
  mkdirSync(folder, { recursive: true })
  for (const { lane, file: path, test } of flaky) {
    say(`a flake, not gating, in the ${lane} lane: ${path} > ${test}`)
    const before = earlier.filter(
      (each) => each.file === path && each.test === test && Date.parse(each.at) >= since,
    )
    const last = before.at(-1)
    if (last !== undefined) {
      say(
        `flaky twice in ${FLAKE_DAYS} days, file a card to fix it: ${path} > ${test} (also at ${last.commit.slice(0, 10)}, ${last.at})`,
      )
    }
    const line: Flake = { at: now.toISOString(), commit, tree, lane, file: path, test }
    appendFileSync(file, `${JSON.stringify(line)}\n`)
  }
}
