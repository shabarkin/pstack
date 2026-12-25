import { join } from "node:path"

import { retainExitCleanup } from "./exit"
import { LockHeld, takeLock } from "./file-lock"
import { fail, git, run, stop } from "./step"

export const MERGE_LOCK = "merge-lock"
export const START_LOCK = "start-lock"
export const GATE_LOCK = "gate-lock"

export interface Worktree {
  readonly path: string
  readonly branch: string | null
}

export const repositoryRoot = (cwd = process.cwd()): Promise<string> =>
  git(cwd, ["rev-parse", "--show-toplevel"])

export const leadDir = async (root: string): Promise<string> =>
  join(await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "pstack")

export async function worktrees(root: string): Promise<readonly Worktree[]> {
  const records = (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0")
  return records
    .map((record) => record.split("\0").filter((field) => field.length > 0))
    .filter((fields) => fields.length > 0)
    .map((fields) => {
      const field = (name: string) =>
        fields.find((f) => f.startsWith(`${name} `))?.slice(name.length + 1)
      return {
        path: field("worktree") ?? "",
        branch: field("branch")?.replace(/^refs\/heads\//u, "") ?? null,
      }
    })
}

export async function ancestor(root: string, a: string, b: string): Promise<boolean> {
  const ran = await run(`${a} in ${b}`, ["git", "merge-base", "--is-ancestor", a, b], {
    cwd: root,
    quiet: true,
  })
  if (ran.code > 1) stop(ran)
  return ran.code === 0
}

export async function branchTip(root: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`
  const ran = await run(`${branch} here`, ["git", "rev-parse", "--verify", "--quiet", ref], {
    cwd: root,
    quiet: true,
  })
  if (ran.code > 1) stop(ran)
  return ran.code === 0 ? ran.stdout.trim() : undefined
}

const CARD_LINE = /^Card: ([a-z0-9][a-z0-9-]*)$/u

export async function cardCommits(
  root: string,
  range: string,
): Promise<readonly { readonly commit: string; readonly cards: readonly string[] }[]> {
  const log = await git(root, ["log", "-z", "--format=%H%n%B", range])
  return log
    .split("\0")
    .filter((text) => text.trim().length > 0)
    .map((record) => {
      const [commit = "", ...message] = record.trim().split("\n")
      const cards = message.flatMap((line) => CARD_LINE.exec(line.trimEnd())?.[1] ?? [])
      return { commit, cards: [...new Set(cards)] }
    })
}

export async function sibling(root: string, name: string): Promise<string> {
  const [main] = await worktrees(root)
  return `${main?.path ?? root}-worktrees/${name}`
}

export const lockPath = async (root: string, name: string): Promise<string> =>
  join(await leadDir(root), name)

export async function holdFile(
  path: string,
  wait = false,
  every = 20_000,
  waiting: (held: string) => void = () => {},
): Promise<() => void> {
  for (let tries = 0; ; tries += 1) {
    try {
      const release = takeLock(path)
      const forget = retainExitCleanup(release)
      return () => {
        forget()
        release()
      }
    } catch (error) {
      if (!(error instanceof LockHeld)) throw error
      if (!wait) fail(error.message, error.exitCode)
      if (tries === 0) waiting(error.message)
      await Bun.sleep(every)
    }
  }
}

export const hold = async (
  root: string,
  name: string,
  wait = false,
  every = 20_000,
): Promise<() => void> => holdFile(await lockPath(root, name), wait, every)
