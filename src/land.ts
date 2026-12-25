import { existsSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { parseArgs } from "node:util"

import { afterLand, afterOf } from "./after-land"
import { cardRisk } from "./board"
import { type Config, loadConfig } from "./config"
import { retainExitCleanup, runExitCleanupsNow } from "./exit"
import {
  CHECKS,
  clearFailures,
  type Done,
  type Failure,
  failuresOf,
  textOf,
  writeFailures,
} from "./failures"
import { recordFlakes } from "./flakes"
import { sayKnown } from "./health"
import { coveredBy, integrate } from "./integrate"
import { failedRun, fileSeconds, readResults } from "./junit"
import { type Job, lanes, type Route, type Runner } from "./lanes"
import { LOCAL_IN } from "./local"
import { GATE, type LaneResult, trustedGate, writeLanes } from "./main-gate"
import { type Check, checkedPush, checkOf, type OwnerSaid } from "./push"
import { recordRedGate } from "./repairs"
import {
  ancestor,
  branchTip,
  cardCommits,
  GATE_LOCK,
  hold,
  leadDir,
  MERGE_LOCK,
  repositoryRoot,
  worktrees,
} from "./repo"
import { hasPass } from "./review-note"
import { Failed, fail, git, type Ran, report, run, runNow, say, step, tail } from "./step"
import { timesFile, writeTimes } from "./times"
import { JOB_IN } from "./vm"

export interface Adapter {
  readonly config: Config
  readonly runner: Runner
  readonly check: Check
  readonly known: (root: string, log: string | undefined) => void
  readonly after: (root: string, landed: string) => Promise<unknown>
}

const FAST_LINES = 150

const USAGE = [
  "usage: pstack land <tip> | --batch <card>... [--ui | --no-ui] [--shards <n>]",
  '       pstack land --fast <tip> [--quick --reason "<the owner\'s words>"] [--ui | --no-ui] [--shards <n>]',
].join("\n")

function unproven(results: string, ended: Ran): string | undefined {
  const read = readResults(results)
  return ended.code !== 0 ? undefined : typeof read === "string" ? read : failedRun(read)
}

type Red = readonly [Done, ...Done[]]

interface Ended {
  readonly ran: readonly Done[]
  readonly lines: readonly LaneResult[]
  readonly failed: Red | undefined
}

async function onVms(
  { config, runner }: Adapter,
  root: string,
  logs: string,
  commit: string,
  jobs: readonly Job[],
): Promise<Ended> {
  if (jobs.length === 0) return { ran: [], lines: [], failed: undefined }
  const times = await timesFile(root, config.gate.times)
  const sent = existsSync(times)
  const names: string[] = []
  const forget = retainExitCleanup(() => {
    runNow(`delete the lanes' VMs: ${names.join(" ")}`, [...runner.command, "delete", ...names], {
      cwd: root,
    })
  })
  const onVm = (job: Job): Promise<Done> => {
    if (job.results !== undefined) rmSync(job.results, { recursive: true, force: true })
    names.push(job.name)
    const log = join(logs, "..", "vm", `${job.name}.log`)
    rmSync(log, { force: true })
    const timed = sent && job.lane === GATE
    const out =
      job.results === undefined ? [] : ["--out", job.results, ...(timed ? ["--file", times] : [])]
    const command = job.command(timed ? `${runner.inbox}/${basename(times)}` : undefined)
    const options = ["--type", job.vmType, ...out, ...job.options, "--", ...command]
    return run(job.label, [...runner.command, "job", job.name, commit, ...options], {
      cwd: root,
      log: join(logs, `${job.log}.log`),
    }).then((each) => {
      const ended = { ...each, log }
      const laned = config.lanes.some(({ name }) => name === job.lane)
      const why = laned && job.results !== undefined ? unproven(job.results, ended) : undefined
      const lane =
        why === undefined ? ended : { ...ended, code: 1, stderr: `${ended.stderr}${why}\n` }
      return { name: job.lane, lane, results: job.results, why }
    })
  }
  const ran: Done[] = []
  if (runner.parallel) ran.push(...(await Promise.all(jobs.map(onVm))))
  else for (const job of jobs) ran.push(await onVm(job))
  const [first, ...others] = ran.filter(({ lane }) => lane.code !== 0)
  if (first === undefined) forget()
  for (const job of jobs.filter((each) => each.lane === GATE)) {
    const files = job.results === undefined ? {} : fileSeconds(job.results)
    if (Object.keys(files).length > 0) writeTimes(times, files)
  }
  const lined = [GATE, ...config.lanes.map(({ name }) => name)]
  return {
    ran,
    lines: lined
      .filter((lane) => ran.some(({ name }) => name === lane))
      .map((lane) => ({
        lane,
        passed: ran.every(({ name, lane: ended }) => name !== lane || ended.code === 0),
      })),
    failed: first === undefined ? undefined : [first, ...others],
  }
}

async function settled(
  { config }: Adapter,
  root: string,
  commit: string,
  ran: readonly Done[],
  lines: readonly LaneResult[],
): Promise<void> {
  for (const { lane } of ran) say(`${lane.label}: exit ${lane.code}`)
  await recordFlakes(root, commit, ran)
  await writeLanes(root, commit, lines, config.lanes)
}

class LaneStopped extends Failed {}
class MainRed extends Failed {}

type Listed = { readonly done: Done; readonly failures: readonly Failure[] }

function whyOf(name: string, listed: readonly Listed[]): readonly string[] {
  const failures = listed.flatMap((each) => each.failures)
  const tests = failures.flatMap(({ test }) => test ?? [])
  const cards = [...new Set(failures.flatMap((each) => each.cards ?? []))]
  const covered = failures.some((each) => each.cards !== undefined)
    ? `, cards: ${cards.length === 0 ? "none" : cards.join(" ")}`
    : ""
  const named = name === CHECKS ? tests.join("; ") : `failures ${tests.length}, first: ${tests[0]}`
  const unnamed = listed.filter((each) => each.failures.every(({ test }) => test === null))
  return [
    ...(tests.length === 0 ? [] : [`${name} ${named}${covered}`]),
    ...unnamed.map(({ done: { lane } }) =>
      `${name} exit ${lane.code}, no failing test in its log ${lane.log ?? ""}`.trimEnd(),
    ),
  ]
}

function stopped(
  { known }: Adapter,
  root: string,
  logs: string,
  commit: string,
  ref: string,
  [first, ...others]: Red,
  covering?: (test: string) => readonly string[],
  red = false,
): never {
  const listed = [first, ...others].map((done) => ({
    done,
    failures: failuresOf(done).map((each) =>
      covering === undefined
        ? each
        : {
            ...each,
            cards: (each.file === null ? [] : covering(each.file)).map((card) =>
              card.replace(/^card\//u, ""),
            ),
          },
    ),
  }))
  for (const { done } of listed) known(root, done.lane.log)
  const failures = listed.flatMap((each) => each.failures)
  for (const { lane, file, test, error } of failures) {
    const where = `${file === null ? "" : `${file} > `}${test ?? "no failed test named"}`
    say(`failed in ${lane}: ${where}: ${error.split("\n")[0]}`)
  }
  say(`every failure: ${writeFailures(logs, commit, failures)}`)
  const whys = [...new Set(listed.map(({ done }) => done.name))].flatMap((name) =>
    whyOf(
      name,
      listed.filter(({ done }) => done.name === name),
    ),
  )
  throw new (red ? MainRed : LaneStopped)(
    `${ref} ${whys.join("; ")}`,
    first.lane.code,
    tail(`${first.lane.stdout}${first.lane.stderr}`),
  )
}

async function trustedMain(root: string, main: string): Promise<void> {
  const [checkout] = await worktrees(root)
  if (checkout?.branch !== "main") {
    fail(
      `refused: the main checkout ${checkout?.path ?? root} is on ${checkout?.branch ?? "a detached HEAD"}, not main`,
    )
  }
  await git(root, ["fetch", "--quiet", "origin"])
  const origin = ["git", "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]
  const tracked = await run("origin/main", origin, { cwd: root, quiet: true })
  const remote = tracked.code === 0 ? tracked.stdout.trim() : undefined
  if (remote !== main) {
    fail(
      `refused: main at ${main.slice(0, 10)} is not origin/main at ${remote?.slice(0, 10) ?? "none"}`,
    )
  }
}

async function trustedCards(root: string, ref: string, main: string, tip: string): Promise<void> {
  for (const { commit, cards } of await cardCommits(root, `${main}..${tip}`)) {
    for (const id of cards) {
      const noted = await branchTip(root, `card/${id}`)
      if (noted === undefined || !(await hasPass(root, noted))) {
        fail(
          `refused: card/${id}${noted === undefined ? " is not here" : ` at ${noted.slice(0, 10)} has no PASS review note`}, and ${ref} holds its commit ${commit.slice(0, 10)}`,
        )
      }
      if (!(await ancestor(root, commit, noted))) {
        fail(
          `refused: ${ref} holds ${commit.slice(0, 10)} of card ${id} after its reviewed tip ${noted.slice(0, 10)}`,
        )
      }
    }
  }
}

async function riskPaths(
  config: Config,
  root: string,
  main: string,
  tip: string,
  changed: readonly string[],
): Promise<readonly string[]> {
  const risky: string[] = []
  for (const { name, paths } of config.risks) {
    const matched = typeof paths === "function" ? paths({ root, main }) : paths
    const touched = changed.filter((path) => matched.test(path))
    if (touched.length > 0) risky.push(`${name}: ${touched.join(", ")}`)
  }
  const ledger = (await git(root, ["ls-tree", "-r", "--name-only", tip, "--", ".dev"])).split("\n")
  const ids = [
    ...new Set((await cardCommits(root, `${main}..${tip}`)).flatMap(({ cards }) => cards)),
  ]
  const risks: string[] = []
  for (const id of ids) {
    for (const file of ledger.filter((path) => path.endsWith(`/${id}.md`))) {
      const risk = cardRisk(await git(root, ["show", `${tip}:${file}`]))
      if (risk !== undefined) risks.push(`card ${id}'s risk: ${risk}`)
    }
  }
  return [...risky, ...new Set(risks)]
}

async function fastRoute(
  config: Config,
  root: string,
  ref: string,
  main: string,
  tip: string,
  changed: readonly string[],
  quick: boolean,
): Promise<void> {
  const risks = await riskPaths(config, root, main, tip, changed)
  if (risks.length > 0) {
    fail(
      `refused: ${ref} touches a risk path, which the fast lane never takes: ${risks.join("; ")}`,
    )
  }
  const numstat = await git(root, ["diff", "--numstat", "--no-renames", main, tip])
  const { aside, areas: deeper } = config.small
  const counted = numstat
    .split("\n")
    .map((row) => row.split("\t"))
    .map(([added = "", deleted = "", path = ""]) => ({
      lines: (Number(added) || 0) + (Number(deleted) || 0),
      code: path.length > 0 && !aside.test(path) && !config.docs.paths.test(path),
    }))
  const lines = counted.reduce((total, row) => total + row.lines, 0)
  const code = counted.reduce((total, row) => total + (row.code ? row.lines : 0), 0)
  const area = (path: string) =>
    deeper.exec(path)?.[0] ?? (path.includes("/") ? `${path.split("/")[0]}/` : "the root")
  const areas = [...new Set(changed.filter((path) => !aside.test(path)).map(area))]
  const why = [
    ...(code >= FAST_LINES ? [`${code} code lines, not under ${FAST_LINES}`] : []),
    ...(areas.length > 1 ? [`${areas.length} areas: ${areas.join(", ")}`] : []),
  ]
  if (why.length > 0 && !quick)
    fail(`refused: ${ref} is no small change for the fast lane: ${why.join("; ")}`)
  const where = areas.length === 0 ? "no area" : areas.join(", ")
  say(
    why.length > 0
      ? `the owner's quick takes it past the small change: ${why.join("; ")}`
      : `a small change: ${code} code lines of ${lines} changed lines in ${where}`,
  )
}

type Given = { readonly tip: string } | { readonly batch: readonly string[] }

interface Options extends Route {
  readonly quick: string | undefined
}

async function moveMain(
  { check }: Adapter,
  root: string,
  tip: string,
  options: Options,
): Promise<string> {
  const checkout = (await worktrees(root)).find((tree) => tree.branch === "main")
  if (checkout === undefined) fail("main is checked out in no worktree, so nothing moves it")
  await step(`fast-forward main to ${tip}`, ["git", "merge", "--quiet", "--ff-only", tip], {
    cwd: checkout.path,
  })
  const owner: OwnerSaid = options.quick === undefined ? {} : { quick: { reason: options.quick } }
  await checkedPush(root, check, ["main"], [], owner)
  return git(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"])
}

async function following({ after }: Adapter, root: string, landed: string): Promise<void> {
  await after(root, landed).catch((error: unknown) => {
    say(`after-land stopped: ${error instanceof Error ? error.message : String(error)}`)
  })
}

async function land(adapter: Adapter, given: Given, options: Options): Promise<string> {
  const { config } = adapter
  const root = await repositoryRoot()
  const release = await hold(root, MERGE_LOCK)
  const main = await git(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"])
  await trustedMain(root, main)
  await trustedGate(root, main, options.fast, config.lanes)
  const refs = "tip" in given ? [given.tip] : given.batch.map((card) => `card/${card}`)
  for (const each of refs) {
    const at = await git(root, ["rev-parse", "--verify", `${each}^{commit}`])
    if (!options.fast) await trustedCards(root, each, main, at)
  }
  const givenTip =
    "tip" in given ? await git(root, ["rev-parse", "--verify", `${given.tip}^{commit}`]) : undefined
  const integration =
    givenTip !== undefined && (await ancestor(root, main, givenTip))
      ? undefined
      : await integrate(root, main, refs)
  const ref = integration?.branch ?? refs[0] ?? ""
  const tip = integration?.tip ?? givenTip ?? ""
  const logs = join(await leadDir(root), "logs", "land")
  clearFailures(logs)
  say(`${ref} at ${tip}`)
  const changed = (await git(root, ["diff", "--name-only", "--no-renames", "-z", main, tip]))
    .split("\0")
    .filter((path) => path.length > 0)
  if (options.fast) {
    await fastRoute(config, root, ref, main, tip, changed, options.quick !== undefined)
  }
  await adapter.check(root, tip, ref)
  const plan = await lanes(config, adapter.runner, root, logs, main, tip, changed, options)
  const checked = await onVms(adapter, root, logs, tip, plan.checks)
  if (checked.failed !== undefined) stopped(adapter, root, logs, tip, ref, checked.failed)
  const before = await onVms(adapter, root, logs, tip, plan.before)
  await settled(adapter, root, tip, before.ran, [
    ...(options.fast ? [] : plan.stoodIn),
    ...before.lines,
  ])
  if (before.failed !== undefined) {
    const gate = before.ran.filter(({ name }) => name === GATE)
    if (gate.some(({ lane }) => lane.code !== 0)) {
      const jobs = gate.map((done) => ({
        ...{ results: done.results, red: done.lane.code !== 0, log: textOf(done) },
      }))
      await recordRedGate(root, tip, config.gate.tests, plan.repair?.stand ?? [], jobs)
    }
    const covering =
      "batch" in given && integration !== undefined
        ? await coveredBy(root, main, integration.merged, config.gate.covers)
        : undefined
    stopped(adapter, root, logs, tip, ref, before.failed, covering)
  }
  const later = [...new Set(plan.after.map(({ lane }) => lane))]
  const releaseGate = later.length === 0 ? () => {} : await hold(root, GATE_LOCK)
  const landed = await moveMain(adapter, root, tip, options)
  release()
  const done = `LANDED ${ref} main=${landed}${options.quick === undefined ? "" : `, quick (reason: ${options.quick})`}`
  if (later.length === 0) {
    if (options.fast) await writeLanes(root, landed, plan.stoodIn, config.lanes)
    await following(adapter, root, landed)
    return done
  }
  const red = later.map((lane) => ({ lane, passed: false }))
  await writeLanes(root, landed, [...plan.stoodIn, ...red], config.lanes)
  say(`main at ${landed}, pushed: main's gate runs now`)
  const gated = await onVms(adapter, root, logs, tip, plan.after)
  await settled(adapter, root, landed, gated.ran, gated.lines)
  if (gated.failed === undefined) releaseGate()
  await following(adapter, root, landed)
  if (gated.failed !== undefined) {
    stopped(adapter, root, logs, landed, landed, gated.failed, undefined, true)
  }
  return done
}

function parsed(
  config: Config,
  args: readonly string[],
): { readonly given: Given; readonly options: Options } {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          batch: { type: "boolean", default: false },
          fast: { type: "boolean", default: false },
          quick: { type: "boolean", default: false },
          ui: { type: "boolean" },
          "no-ui": { type: "boolean" },
          shards: { type: "string" },
          reason: { type: "string" },
        },
      })
    } catch {
      return fail(USAGE)
    }
  })()
  const [first, ...extra] = positionals
  const reason = values.reason?.trim() ?? ""
  const shards =
    values.shards === undefined
      ? undefined
      : /^\d+$/u.test(values.shards)
        ? Number(values.shards)
        : Number.NaN
  if (
    first === undefined ||
    (!values.batch && extra.length > 0) ||
    (shards !== undefined &&
      (!Number.isInteger(shards) || shards < 1 || shards > config.gate.shards)) ||
    values.quick !== reason.length > 0 ||
    (values.quick && !values.fast) ||
    (values.fast && values.batch)
  ) {
    fail(USAGE)
  }
  return {
    given: values.batch ? { batch: positionals } : { tip: first },
    options: {
      ui: values.ui === true ? true : values["no-ui"] === true ? false : undefined,
      shards,
      fast: values.fast,
      quick: values.quick ? reason : undefined,
    },
  }
}

export async function cli(adapter: Adapter): Promise<void> {
  let ref = "the landing"
  try {
    const { given, options } = parsed(adapter.config, process.argv.slice(2))
    ref = "tip" in given ? given.tip : `the batch ${given.batch.join(" ")}`
    say(await land(adapter, given, options))
  } catch (error) {
    if (!(error instanceof Failed)) throw error
    report(error)
    await runExitCleanupsNow()
    say(
      error instanceof MainRed
        ? `MAIN RED ${error.message}`
        : error instanceof LaneStopped
          ? `STOPPED ${error.message}`
          : `STOPPED ${ref} ${error.message}`,
    )
    process.exit(error.code)
  }
}

export const landing = (config: Config): Adapter => ({
  config,
  runner: {
    command: [process.execPath, join(import.meta.dir, "pstack.ts"), "vm"],
    inbox: config.runners.boat === undefined ? LOCAL_IN : JOB_IN,
    review: join(import.meta.dir, "vm-card.sh"),
    parallel: config.runners.boat !== undefined,
  },
  check: checkOf(config),
  known: (root, log) => sayKnown(root, config.knownFailures, log),
  after: (root, landed) => afterLand(root, landed, afterOf(config)),
})

export async function main(): Promise<void> {
  await cli(landing(loadConfig(await repositoryRoot())))
}
