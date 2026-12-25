import { branchTip } from "./repo"
import { fail, git, run, say } from "./step"

export interface Integration {
  readonly branch: string
  readonly tip: string
  readonly merged: readonly string[]
}

async function freeBranch(root: string, now: Date): Promise<string> {
  const time = now
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z")
  const first = `integration/land-${time}`
  let branch = first
  for (let nth = 2; (await branchTip(root, branch)) !== undefined; nth += 1) {
    branch = `${first}-${nth}`
  }
  return branch
}

export interface Side {
  readonly name: string
  readonly commit: string
}

export interface Merged {
  readonly tip: string
  readonly merged: readonly string[]
  readonly conflicts: readonly { readonly name: string; readonly files: string }[]
}

async function mergeEach(
  root: string,
  from: string,
  sides: readonly Side[],
  into: string,
): Promise<Merged> {
  let tip = from
  const merged: string[] = []
  const conflicts: { readonly name: string; readonly files: string }[] = []
  for (const { name, commit } of sides) {
    const tree = await run(
      `merge ${name}`,
      ["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", tip, commit],
      { cwd: root, quiet: true },
    )
    if (tree.code === 1) {
      conflicts.push({ name, files: tree.stdout.trim().split("\n").slice(1).join(" ") })
      continue
    }
    if (tree.code !== 0)
      fail(`git merge-tree of ${name} exited ${tree.code}: ${tree.stderr.trim()}`)
    const [written = ""] = tree.stdout.trim().split("\n")
    tip = await git(root, [
      "commit-tree",
      written,
      "-p",
      tip,
      "-p",
      commit,
      "-m",
      `Merge branch '${name}' into ${into}`,
    ])
    merged.push(name)
  }
  return { tip, merged, conflicts }
}

export async function integrate(
  root: string,
  main: string,
  refs: readonly string[],
): Promise<Integration> {
  const branch = await freeBranch(root, new Date())
  const sides: Side[] = []
  for (const ref of refs) {
    sides.push({ name: ref, commit: await git(root, ["rev-parse", "--verify", `${ref}^{commit}`]) })
  }
  const { tip, merged, conflicts } = await mergeEach(root, main, sides, branch)
  for (const { name, files } of conflicts) {
    say(`${name} left the batch: its merge into ${branch} conflicts in ${files}`)
  }
  if (merged.length === 0) fail(`nothing to land: the merge of ${refs.join(" ")} conflicts`)
  await git(root, ["update-ref", `refs/heads/${branch}`, tip, ""])
  say(`${branch} at ${tip.slice(0, 10)}: main and ${merged.join(" ")}`)
  return { branch, tip, merged }
}

export async function coveredBy(
  root: string,
  main: string,
  refs: readonly string[],
  covers: (test: string, path: string) => boolean,
): Promise<(test: string) => readonly string[]> {
  const changed: { readonly ref: string; readonly paths: readonly string[] }[] = []
  for (const ref of refs) {
    const paths = (await git(root, ["diff", "--name-only", `${main}...${ref}`])).split("\n")
    changed.push({ ref, paths })
  }
  return (test) =>
    changed.filter(({ paths }) => paths.some((path) => covers(test, path))).map(({ ref }) => ref)
}
