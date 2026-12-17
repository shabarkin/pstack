import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { archiveFeatures } from "./archive"
import { type Config, loadConfig } from "./config"
import { type Check, checkedPush, checkOf, readPushes } from "./push"
import { ancestor, branchTip, cardCommits, leadDir, repositoryRoot, worktrees } from "./repo"
import { Failed, fail, git, run, say, stop } from "./step"
import { deleteVmNamedExactly } from "./vm"

export interface Landing {
  readonly at: string
  readonly sha: string
  readonly cards: readonly string[]
  readonly failed: readonly string[]
  readonly kept: readonly string[]
  readonly unrecorded: readonly string[]
  readonly archived: readonly string[]
}

export interface Adapter {
  readonly check: Check
  readonly deleteVm: (name: string) => Promise<readonly string[]>
  readonly hook: readonly string[]
}

interface Report {
  readonly failed: string[]
  readonly kept: string[]
}

export async function attempt(
  failed: string[],
  name: string,
  body: () => Promise<void>,
): Promise<boolean> {
  try {
    await body()
    return true
  } catch (error) {
    if (error instanceof Failed && error.output.length > 0) console.error(error.output)
    say(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
    failed.push(name)
    return false
  }
}

async function landedRange(root: string, sha: string): Promise<string> {
  const push = (await readPushes(root))
    .flatMap((line) => line.refs)
    .filter((ref) => ref.ref === "refs/heads/main" && ref.to === sha)
    .at(-1)
  if (push === undefined) fail(`pushes.jsonl records no push of main to ${sha}`)
  return push.from === null ? sha : `${push.from}..${sha}`
}

async function landedCards(root: string, range: string): Promise<readonly string[]> {
  const commits = await cardCommits(root, range)
  return [...new Set(commits.flatMap(({ cards }) => cards))].sort()
}

async function cleanup(
  root: string,
  sha: string,
  id: string,
  report: Report,
  adapter: Adapter,
): Promise<void> {
  const branch = `card/${id}`
  const tree = (await worktrees(root)).find((each) => each.branch === branch)
  if (tree !== undefined && (await git(tree.path, ["status", "--porcelain"])).length > 0) {
    say(`kept ${tree.path}, which is dirty, and ${branch} in it`)
    report.kept.push(tree.path)
  } else {
    if (tree !== undefined) {
      await git(root, ["worktree", "remove", tree.path])
      say(`removed the worktree ${tree.path}`)
    }
    const tip = await branchTip(root, branch)
    if (tip !== undefined && (await ancestor(root, tip, sha))) {
      await git(root, ["branch", "--quiet", "-D", branch])
      say(`deleted ${branch}`)
    } else if (tip !== undefined) {
      say(`kept ${branch}: main does not hold its tip ${tip.slice(0, 10)}`)
      report.kept.push(branch)
    }
    const tracked = await run(
      `origin's ${branch}`,
      ["git", "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`],
      { cwd: root, quiet: true },
    )
    const remote = tracked.stdout.trim()
    if (tracked.code === 0 && (await ancestor(root, remote, sha))) {
      await checkedPush(root, adapter.check, [`:${branch}`])
      say(`deleted ${branch} on origin`)
    }
  }
  for (const vm of await adapter.deleteVm(`card-${id}`)) say(`deleted the VM ${vm}`)
}

async function audit(root: string, lead: string): Promise<string[]> {
  const mains = (await readPushes(root)).flatMap((line) =>
    line.refs.filter((ref) => ref.ref === "refs/heads/main"),
  )
  const mark = join(lead, "audited")
  const head = await git(root, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
  const since = existsSync(mark) ? readFileSync(mark, "utf8").trim() : mains[0]?.from
  if (since === undefined) {
    say(`no push of main is recorded yet: the audit starts at ${head.slice(0, 10)}`)
    writeFileSync(mark, `${head}\n`)
    return []
  }
  const firstParents = async (range: readonly string[]) =>
    (await git(root, ["rev-list", "--first-parent", ...range]))
      .split("\n")
      .filter((line) => line.length > 0)
  const sent = new Set<string>()
  for (const { from, to } of mains) {
    if (to !== null)
      for (const commit of await firstParents(from === null ? [to] : [to, `^${from}`]))
        sent.add(commit)
  }
  const audited = await firstParents(since === null ? [head] : [head, `^${since}`])
  const unrecorded = audited.filter((commit) => !sent.has(commit)).reverse()
  for (const commit of unrecorded)
    say(`unrecorded: ${commit} is on origin's main, sent by no checked push`)
  writeFileSync(mark, `${head}\n`)
  return unrecorded
}

export async function afterLand(root: string, sha: string, adapter: Adapter): Promise<Landing> {
  const report: Report = { failed: [], kept: [] }
  const lead = await leadDir(root)
  const logs = join(lead, "logs", "after-land")
  mkdirSync(logs, { recursive: true })
  let cards: readonly string[] = []
  await attempt(report.failed, "cards", async () => {
    await git(root, ["fetch", "--quiet", "--prune", "origin"])
    cards = await landedCards(root, await landedRange(root, sha))
  })
  for (const id of cards)
    await attempt(report.failed, `cleanup ${id}`, () => cleanup(root, sha, id, report, adapter))
  let archived: readonly string[] = []
  await attempt(report.failed, "archive", async () => {
    archived = await archiveFeatures(root, adapter.check)
  })
  const checkout = (await worktrees(root)).find((tree) => tree.branch === "main")?.path ?? root
  if (adapter.hook.length > 0) {
    await attempt(report.failed, "hook", async () => {
      const ran = await run("the after-land hook", [...adapter.hook, sha], {
        cwd: checkout,
        log: join(logs, "hook.log"),
      })
      if (ran.code !== 0) stop(ran)
    })
  }

  let unrecorded: readonly string[] = []
  await attempt(report.failed, "audit", async () => {
    unrecorded = await audit(root, lead)
  })
  const landing: Landing = {
    at: new Date().toISOString(),
    sha,
    cards,
    failed: report.failed,
    kept: report.kept,
    unrecorded,
    archived,
  }
  const line = JSON.stringify(landing)
  appendFileSync(join(lead, "landings.jsonl"), `${line}\n`)
  console.log(line)
  say(
    report.failed.length === 0
      ? `after the landing of ${sha.slice(0, 10)}: every step passed`
      : `after the landing of ${sha.slice(0, 10)}: failed ${report.failed.join(", ")}`,
  )
  return landing
}

export async function cli(adapter: Adapter): Promise<void> {
  const [ref, ...extra] = process.argv.slice(2)
  if (ref === undefined || extra.length > 0) fail("usage: after-land <main sha>")
  const root = await repositoryRoot()
  const sha = await git(root, ["rev-parse", "--verify", `${ref}^{commit}`])
  if ((await afterLand(root, sha, adapter)).failed.length > 0) process.exit(1)
}

export const afterOf = (config: Config): Adapter => ({
  check: checkOf(config),
  deleteVm: async (name) => (config.runners.boat === undefined ? [] : deleteVmNamedExactly(name)),
  hook: [],
})

export async function main(): Promise<void> {
  await cli(afterOf(loadConfig(await repositoryRoot())))
}
