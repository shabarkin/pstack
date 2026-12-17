import { overBudget } from "./budget"
import type { Boat } from "./config"
import { alive, appendJob, type JobLine, lastStart, readJobs, snapshotMade } from "./jobs"
import { hold, leadDir, START_LOCK } from "./repo"
import { fail, say } from "./step"
import { boat, create, deleteVms, type Listed, listed, live, refuse, sh, usage } from "./vm"

const POOL_IDLE_SECONDS = 1200
const MARGIN_SECONDS = 60
const MAX_AGE_MS = 24 * 60 * 60_000

const clean = (config: Boat): string => `set -e
${config.clean}
rm -rf "$HOME/job" "$HOME"/.ascii/processes/*`

export const poolOf = (config: Boat, type = ""): string => `pool-${config.snapshot}-${type}`

function byVm(lines: readonly JobLine[]) {
  const last = new Map<string, JobLine>()
  const made = new Map<string, JobLine>()
  for (const line of lines) {
    if (line.on === undefined) continue
    last.set(line.on, line)
    if (line.made === true) made.set(line.on, line)
  }
  return { last, made }
}

const working = (line: JobLine | undefined): boolean =>
  line?.event === "start" && line.pid !== process.pid && alive(line.pid)

const workingOn = (lines: readonly JobLine[], prefix: string): readonly string[] =>
  [...byVm(lines).last].flatMap(([on, line]) =>
    on.startsWith(prefix) && working(line) ? [on] : [],
  )

export function freeVms(
  lines: readonly JobLine[],
  listed: readonly Listed[],
  prefix: string,
  snapshot: Date | undefined,
) {
  const { last, made } = byVm(lines)
  const now = Date.now()
  return listed
    .flatMap((vm) => {
      const end = vm.name === undefined ? undefined : last.get(vm.name)
      const from = vm.name === undefined ? undefined : made.get(vm.name)
      const at = Date.parse(end?.at ?? "")
      const fresh = from !== undefined && Date.parse(from.at) > (snapshot?.getTime() ?? 0)
      const freed = end?.event === "end" && end.freed === true
      const ends = at + (POOL_IDLE_SECONDS - MARGIN_SECONDS) * 1000
      return vm.name?.startsWith(prefix) && live(vm) && fresh && freed && ends > now
        ? [{ id: vm.id, name: vm.name, at }]
        : []
    })
    .sort((a, b) => b.at - a.at)
}

export const take = (
  config: Boat,
  lines: readonly JobLine[],
  listed: readonly Listed[],
  type: string,
  snapshot: Date | undefined,
): { readonly name: string; readonly id: string } | undefined =>
  freeVms(lines, listed, `${poolOf(config, type)}-`, snapshot)[0]

export const busy = (config: Boat, lines: readonly JobLine[], type: string): boolean =>
  workingOn(lines, `${poolOf(config, type)}-`).length > 0

export function nextPoolNames(
  config: Boat,
  lines: readonly JobLine[],
  all: readonly Listed[],
  type: string,
  snapshot: Date | undefined,
  target: number,
): readonly string[] {
  const prefix = `${poolOf(config, type)}-`
  const free = freeVms(lines, all, prefix, snapshot).map((vm) => vm.name)
  const members = new Set([...free, ...workingOn(lines, prefix)])
  const taken = new Set([...all.flatMap((vm) => vm.name ?? []), ...members])
  const names: string[] = []
  for (let k = 1; names.length < target - members.size; k += 1) {
    if (!taken.has(`${prefix}${k}`)) names.push(`${prefix}${k}`)
  }
  return names
}

export const heldOn = (lines: readonly JobLine[]): ReadonlyMap<string, string> =>
  new Map(
    [...byVm(lines).last].flatMap(([on, line]) =>
      line.freed === true ? [] : [[on, line.job] as const],
    ),
  )

export function own(lines: readonly JobLine[], job: string): string | undefined {
  const on = lastStart(lines, job)?.on
  return on !== undefined && heldOn(lines).get(on) === job ? on : undefined
}

export async function giveBack(
  config: Boat,
  dir: string,
  vm: string,
  on: string,
  pid: string,
): Promise<boolean> {
  const made = byVm(readJobs(dir)).made.get(on)
  if (made === undefined || Date.now() - Date.parse(made.at) > MAX_AGE_MS) return false
  const left = await boat(["exec", vm, "--kill", pid])
    .then(() => sh(vm, clean(config)))
    .then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
  if (left === undefined) {
    return boat(["extend", vm, "--ttl", String(POOL_IDLE_SECONDS)]).then(
      () => true,
      () => false,
    )
  }
  say(`${on}: not clean, so not given back: ${left.slice(0, 200)}`)
  return false
}

async function up(root: string, config: Boat, count: number, type: string): Promise<void> {
  const dir = await leadDir(root)
  const line = (event: JobLine["event"], on: string, more: Partial<JobLine> = {}): JobLine => ({
    at: new Date().toISOString(),
    event,
    job: "pool-up",
    type,
    pid: process.pid,
    ttl: POOL_IDLE_SECONDS,
    on,
    ...more,
  })
  const release = await hold(root, START_LOCK, true, 250)
  let names: readonly string[] = []
  try {
    const lines = readJobs(dir)
    const all = await listed()
    names = nextPoolNames(config, lines, all, type, snapshotMade(dir, config.snapshot)?.at, count)
    const over = names.length > 0 ? await overBudget(dir) : undefined
    if (over !== undefined) refuse(over)
    for (const name of names) appendJob(dir, line("start", name, { made: true }))
  } finally {
    release()
  }
  const made = await Promise.allSettled(
    names.map((name) => create(config, name, type, config.snapshot, POOL_IDLE_SECONDS)),
  )
  for (const [index, name] of names.entries()) {
    const ok = made[index]?.status === "fulfilled"
    appendJob(dir, line("end", name, ok ? { exit: 0, freed: true } : { exit: 1 }))
  }
  const failed = made.flatMap((each) => (each.status === "rejected" ? [String(each.reason)] : []))
  if (failed.length > 0) fail(`the pool lacks ${failed.length} of its VMs: ${failed.join("; ")}`)
  say(
    `${poolOf(config, type)}: ${count} VMs, ${names.length} made, each ends after ${POOL_IDLE_SECONDS} s idle`,
  )
}

async function down(root: string, config: Boat): Promise<void> {
  const dir = await leadDir(root)
  const release = await hold(root, START_LOCK, true, 250)
  try {
    const lines = readJobs(dir)
    const running = new Set(workingOn(lines, poolOf(config)))
    const ids = await deleteVms((name) => name.startsWith(poolOf(config)) && !running.has(name))
    say(`deleted ${ids.length} VMs of the pool`)
    for (const name of running) say(`${name}: kept, a job runs on it; its idle time ends it after`)
  } finally {
    release()
  }
}

export async function pool(root: string, config: Boat, args: readonly string[]): Promise<void> {
  const [verb, count = "", flag, type = "default"] = args
  if (verb === "down" && args.length === 1) return down(root, config)
  const typed = args.length === 2 || (flag === "--type" && args.length === 4)
  if (verb !== "up" || !/^[1-9]\d*$/u.test(count) || !typed) fail(usage)
  return up(root, config, Number(count), type)
}
