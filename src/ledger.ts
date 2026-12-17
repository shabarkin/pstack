import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, normalize } from "node:path"

import { loadConfig } from "./config"
import { type Check, checkedPush, checkOf } from "./push"
import { ancestor, hold, MERGE_LOCK, repositoryRoot, worktrees } from "./repo"
import { fail, git, run, say } from "./step"

const USAGE = "usage: ledger commit <message> <path>..."

async function settle(tree: string, main: string, commit: string): Promise<void> {
  const changed = (await git(tree, ["diff", "--name-only", main, commit]))
    .split("\n")
    .filter(Boolean)
  for (const path of changed) {
    const target = await run(
      "the commit's blob",
      ["git", "rev-parse", "--verify", `${commit}:${path}`],
      {
        cwd: tree,
        quiet: true,
      },
    )
    const here = await run("the checkout's blob", ["git", "hash-object", "--", path], {
      cwd: tree,
      quiet: true,
    })
    if (target.code !== 0 || here.code !== 0 || target.stdout.trim() !== here.stdout.trim())
      continue
    const before = await run("main's blob", ["git", "cat-file", "-e", `${main}:${path}`], {
      cwd: tree,
      quiet: true,
    })
    if (before.code === 0) await git(tree, ["checkout", main, "--", path])
    else rmSync(join(tree, path))
  }
}

async function follow(root: string, commit: string): Promise<void> {
  const checkout = (await worktrees(root)).find((tree) => tree.branch === "main")
  const main = await git(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"])
  if (checkout === undefined || !(await ancestor(root, main, commit))) {
    say(
      `local main at ${main.slice(0, 10)} has moved from origin's: it stays, without ${commit.slice(0, 10)}`,
    )
    return
  }
  await settle(checkout.path, main, commit)
  const forward = ["git", "merge", "--quiet", "--ff-only", commit]
  const ran = await run(`fast-forward main to ${commit.slice(0, 10)}`, forward, {
    cwd: checkout.path,
  })
  if (ran.code !== 0) say(`main stays at ${main.slice(0, 10)}: ${ran.stderr.trim()}`)
}

export async function ledgerCommit(
  root: string,
  check: Check,
  message: string,
  edit: (tree: string) => Promise<void>,
): Promise<string | undefined> {
  const commits = await ledgerCommits(root, check, async (tree, commit) => {
    await edit(tree)
    await commit(message)
  })
  return commits.at(-1)
}

export async function ledgerCommits(
  root: string,
  check: Check,
  edit: (tree: string, commit: (message: string) => Promise<void>) => Promise<void>,
): Promise<readonly string[]> {
  const release = await hold(root, MERGE_LOCK, true)
  const tree = mkdtempSync(join(tmpdir(), "ledger-"))
  const commits: string[] = []
  try {
    await git(root, ["fetch", "--quiet", "origin"])
    const base = await git(root, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
    await git(root, ["worktree", "add", "--quiet", "--detach", tree, base])
    await edit(tree, async (message) => {
      await git(tree, ["add", "--all"])
      const staged = await run("the ledger's change", ["git", "diff", "--cached", "--quiet"], {
        cwd: tree,
        quiet: true,
      })
      if (staged.code === 0) return
      await git(tree, ["commit", "--quiet", "--no-verify", "-m", message])
      commits.push(await git(tree, ["rev-parse", "HEAD"]))
    })
    const tip = commits.at(-1)
    if (tip === undefined) {
      say("the ledger is as origin's main has it: nothing to commit")
      return commits
    }
    await checkedPush(root, check, [`${tip}:main`])
    say(`ledger commit ${commits.map((c) => c.slice(0, 10)).join(", ")} on origin's main`)
    await follow(root, tip)
    return commits
  } finally {
    await run("remove the ledger's worktree", ["git", "worktree", "remove", "--force", tree], {
      cwd: root,
      quiet: true,
    })
    rmSync(tree, { recursive: true, force: true })
    release()
  }
}

export async function cli(check: Check): Promise<void> {
  const [command, message, ...paths] = process.argv.slice(2)
  if (command !== "commit" || message === undefined || paths.length === 0) fail(USAGE)
  const root = await repositoryRoot()
  for (const path of paths) {
    if (isAbsolute(path) || normalize(path).startsWith("..")) {
      fail(`${path}: a path in the repository, relative to its root`)
    }
  }
  await ledgerCommit(root, check, message, async (tree) => {
    for (const path of paths) {
      const from = join(root, path)
      const to = join(tree, path)
      if (existsSync(from)) {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
      } else {
        rmSync(to, { force: true })
      }
    }
  })
}

export async function main(): Promise<void> {
  await cli(checkOf(loadConfig(await repositoryRoot())))
}
