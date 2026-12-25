import { mkdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

import type { Config } from "./config"
import { CHECKS } from "./failures"
import { GATE, type LaneResult, passedLanes, standIn } from "./main-gate"
import { type Repair, repairOf } from "./repairs"
import { leadDir } from "./repo"
import { git, run, say, step, stop } from "./step"
import { readTimes, slowestPart, timesFile } from "./times"

const FAST_BUDGET_SECONDS = 300
const AFFECTED_MAP = "affected-map.json"

const CHECK = `red=0
check() {
  echo "== $*"
  "$@" && return
  code=$?
  echo "FAILED: $*, exit $code"
  if [ "$red" = 0 ]; then red=$code; fi
}`

export interface Runner {
  readonly command: readonly string[]
  readonly inbox: string
  readonly review: string
  readonly parallel: boolean
}

export interface Job {
  readonly name: string
  readonly lane: string
  readonly label: string
  readonly log: string
  readonly vmType: string
  readonly command: (times: string | undefined) => readonly string[]
  readonly options: readonly string[]
  readonly results?: string
}

export interface Route {
  readonly fast: boolean
  readonly ui: boolean | undefined
  readonly shards: number | undefined
}

interface Lanes {
  readonly checks: readonly Job[]
  readonly before: readonly Job[]
  readonly after: readonly Job[]
  readonly stoodIn: readonly LaneResult[]
  readonly repair?: Repair
}

function fastShards(
  files: readonly string[],
  times: Readonly<Record<string, number>>,
  most: number,
): number {
  const counts = Array.from({ length: most }, (_, at) => ({
    shards: at + 1,
    seconds: Math.round(slowestPart(files, times, at + 1)),
  }))
  const least = counts.reduce((best, count) => (count.seconds < best.seconds ? count : best))
  return (counts.find((count) => count.seconds <= FAST_BUDGET_SECONDS) ?? least).shards
}

async function ownTests(
  config: Config,
  root: string,
  main: string,
  tip: string,
): Promise<readonly string[]> {
  const kept = ["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", main, tip]
  return (await git(root, kept))
    .split("\0")
    .filter((path) => path !== "" && config.gate.tests(path))
}

async function splitBy(config: Config, root: string, tip: string): Promise<number> {
  const { tests, shards: most } = config.gate
  const listed = await git(root, ["ls-tree", "-r", "--name-only", tip])
  const files = listed.split("\n").filter((path) => tests(path)).length
  const shards = Math.max(1, Math.min(most, files))
  say(`split into ${shards}: the tip's ${files} test files, at most ${most} jobs`)
  return shards
}

async function checkedDocs(
  config: Config,
  root: string,
  tip: string,
  paths: readonly string[],
): Promise<boolean> {
  const command = config.docs.checked({ tip, paths })
  const ran = await run("the docs' checks", command, { cwd: root, quiet: true })
  if (ran.code > 1) stop(ran)
  return ran.code === 0
}

function checksCommand(config: Config, changed: readonly string[]): readonly string[] {
  const groups = config.checks
  const gated = groups.filter(({ paths }) => paths !== undefined)
  const body = groups.map((group) => {
    const lines = group.commands.map((command) => `check ${command}`).join("\n")
    const at = gated.indexOf(group) + 1
    return at === 0 ? lines : `if [ "$${at}" = 1 ]; then\n${lines}\nfi`
  })
  const flags = gated.map(({ paths }) => (changed.some((path) => paths?.test(path)) ? "1" : "0"))
  return ["bash", "-c", [CHECK, ...body, 'exit "$red"'].join("\n"), CHECKS, ...flags]
}

export async function lanes(
  config: Config,
  runner: Runner,
  root: string,
  logs: string,
  main: string,
  tip: string,
  changed: readonly string[],
  route: Route,
): Promise<Lanes> {
  const { docs } = config
  const docsOnly = changed.every((path) => docs.paths.test(path) && !docs.except.test(path))
  const checkedOnly = docsOnly && (await checkedDocs(config, root, tip, changed))
  if (docsOnly) {
    say(
      checkedOnly
        ? "the tip changes only docs-only paths, one of them checked: the checks alone"
        : "the tip changes only docs-only paths: no lane",
    )
  }
  const passed = await passedLanes(root, tip, config.lanes)
  const stoodIn: string[] = []
  const stood = (lane: string): boolean => {
    if (passed.has(lane)) stoodIn.push(lane)
    return passed.has(lane)
  }
  const gates = !docsOnly && !stood(GATE)
  const triggered = config.lanes.filter(
    ({ name, paths }) =>
      route.ui ?? (!docsOnly && changed.some((path) => paths.test(path)) && !stood(name)),
  )
  const listed = gates
    ? await step("the affected tests", config.affected.list({ main, tip }), {
        cwd: root,
        quiet: true,
      })
    : undefined
  const affected = listed?.split("\n").filter((line) => line.length > 0)
  const tests = affected ?? []
  if (affected !== undefined) {
    mkdirSync(await leadDir(root), { recursive: true })
    writeFileSync(
      join(await leadDir(root), AFFECTED_MAP),
      `${JSON.stringify({ main, tip, tests }, null, 2)}\n`,
    )
    say(`${tests.length} affected e2e files`)
  }
  const own = gates ? await ownTests(config, root, main, tip) : []
  const held = stoodIn.flatMap((lane) => {
    const line = passed.get(lane)
    return line === undefined ? [] : [standIn(line)]
  })
  if (held.length > 0) say(`passed already, so not run again: ${held.join(", ")}`)
  const { only } = config.gate
  const repair =
    gates && !route.fast && only !== undefined ? await repairOf(config, root, tip) : undefined
  if (repair !== undefined) {
    say(
      `a repair of ${repair.commit.slice(0, 10)} in test files alone: ${repair.files.length} run, ${repair.stand.length} that passed there stand in`,
    )
  }
  const shards =
    repair !== undefined || !gates ? 1 : (route.shards ?? (await splitBy(config, root, tip)))
  const ten = tip.slice(0, 10)
  const jobs = (
    lane: string,
    label: string,
    count: number,
    command: (shard: string | undefined, times: string | undefined) => readonly string[],
    more: (log: string) => Partial<Job> = () => ({}),
  ): readonly Job[] =>
    Array.from({ length: count }, (_, at) => {
      const part = `${at + 1}/${count}`
      const [called, log] =
        count === 1 ? [label, lane] : [`${label} ${part}`, `${lane}-${at + 1}of${count}`]
      const name = `land-${log}-${ten}`
      return {
        name,
        lane,
        label: called,
        log,
        vmType: "default",
        command: (times: string | undefined) => command(count === 1 ? undefined : part, times),
        options: [],
        ...more(log),
      }
    })
  const results = (log: string) => ({ results: join(logs, "results", log) })
  const gated = jobs(
    GATE,
    GATE,
    gates ? shards : 0,
    (shard, times) =>
      repair !== undefined && only !== undefined
        ? only({ main, tip, files: repair.files, own })
        : config.gate.command({ main, tip, affected: tests, own, shard, times }),
    results,
  )
  const checks = gates || checkedOnly
  const checked = jobs(CHECKS, CHECKS, checks ? 1 : 0, () => checksCommand(config, changed))
  const laned = triggered.flatMap(({ name, command }) =>
    jobs(name, name, 1, () => command, results),
  )
  const passedLines = stoodIn.map((lane) => ({ lane, passed: true }))
  if (!route.fast) {
    return {
      ...{ checks: checked, before: [...gated, ...laned], after: [], stoodIn: passedLines },
      ...(repair === undefined ? {} : { repair }),
    }
  }
  const times = readTimes(await timesFile(root, config.gate.times))
  const count = route.shards ?? fastShards(tests, times, config.gate.shards)
  const flowing = triggered.map(({ name }) => `, ${name}`).join("")
  const alone = stoodIn.includes(GATE) ? "the gate passed at this tree" : "the gate does not run"
  say(
    gates
      ? `the checks, then the review and ${tests.length} affected e2e files in ${count} jobs${flowing}, at once`
      : checks || triggered.length > 0
        ? `${checks ? "the checks, then " : ""}the review${flowing}`
        : `the review alone: ${alone}`,
  )
  const review = jobs(
    "review",
    "review",
    1,
    () => [
      ...["env", `PSTACK_GUIDES=${config.card.guides}`],
      ...["bash", `${runner.inbox}/${basename(runner.review)}`, "--diff", main],
    ],
    () => ({
      name: `review-${ten}`,
      options: ["--sign-in", "claude", "--file", runner.review],
    }),
  )
  const affectedJobs = jobs("affected", "affected tests", gates ? count : 0, (shard) =>
    config.affected.run({ main, shard }),
  )
  return {
    checks: checked,
    before: [...laned, ...review, ...affectedJobs],
    after: gated,
    stoodIn: passedLines,
  }
}
