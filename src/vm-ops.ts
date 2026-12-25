import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { z } from "zod"

import { refuseOverBudget, starts, startsLine } from "./budget"
import type { Boat, Config } from "./config"
import {
  alive,
  apartLimit,
  apartVms,
  DEFAULT_TTL_SECONDS,
  isApart,
  isCounted,
  type JobLine,
  type Kinds,
  kindOf,
  lastLine,
  lastStart,
  logOf,
  NO_KINDS,
  pauseOf,
  readJobs,
  readLimits,
  readRows,
  runningCounted,
  runningMachinery,
  snapshotMade,
  spends,
  spentToday,
  stop,
  stopped,
  TOOLS,
} from "./jobs"
import { freeVms, heldOn, poolOf } from "./pool"
import { leadDir } from "./repo"
import { fail, git, say, step } from "./step"
import {
  attach,
  boat,
  create,
  deleteVms,
  frames,
  type Listed,
  listed,
  live,
  quote,
  remove,
  sh,
  start,
  VM_PATH,
  vmNamed,
} from "./vm"

const HOUR_MS = 60 * 60_000
const OWN_SETUP = join(import.meta.dir, "boat-setup.sh")
const VARIABLE = /^[A-Za-z_]\w*=/u

function age(at: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / 60_000))
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`
}

const runningHere = (lines: readonly JobLine[]): readonly Listed[] =>
  [...new Set(lines.map((line) => line.job))].flatMap((name) => {
    const last = lastLine(lines, name)
    return last?.event === "start" && alive(last.pid) ? [{ id: "local", name }] : []
  })

export async function ps(root: string, config: Config, json: boolean): Promise<void> {
  const boatConfig = config.runners.boat
  const kinds = config.jobs ?? NO_KINDS
  const dir = await leadDir(root)
  const now = new Date()
  const limits = readLimits(dir)
  const rows = readRows(dir)
  const lines = readJobs(dir, rows)
  const spent = spentToday(rows, now)
  const pause = pauseOf(dir)
  const all = boatConfig === undefined ? runningHere(lines) : await listed()
  const on = heldOn(lines)
  const named = all.flatMap((vm) =>
    vm.name === undefined ? [] : [{ id: vm.id, name: on.get(vm.name) ?? vm.name, live: live(vm) }],
  )
  const jobs = named
    .filter((vm) => isCounted(kinds, vm.name) || lastStart(lines, vm.name) !== undefined)
    .map((vm) => {
      const started = lastStart(lines, vm.name)
      const last = lastLine(lines, vm.name)
      const holder = last?.event === "start" && alive(last.pid) ? last.pid : undefined
      return {
        name: vm.name,
        vm: vm.id,
        counted: isCounted(kinds, vm.name),
        ...(started === undefined ? {} : { started: started.at, age: age(started.at, now) }),
        ...(started?.card === undefined ? {} : { card: started.card }),
        ...(holder === undefined ? {} : { holder }),
      }
    })
  const machinery = runningMachinery(
    kinds,
    lines,
    named.flatMap((vm) => (vm.live ? [vm.name] : [])),
    process.pid,
  )
  const apart = kinds.apart
  const apartRunning = machinery.filter((name) => isApart(kinds, name)).length
  const made = boatConfig === undefined ? undefined : snapshotMade(dir, boatConfig.snapshot)
  const stale = async (boat: Boat, from: string) =>
    (await git(root, ["diff", "--name-only", from, "main", "--", ...boat.warm]))
      .split("\n")
      .filter((path) => path !== "")
  const state = {
    jobs,
    counted: runningCounted(
      kinds,
      lines,
      named.flatMap((vm) => (vm.live ? [vm.name] : [])),
      process.pid,
    ).length,
    maxJobs: limits.maxJobs,
    machinery: machinery.filter((name) => !isApart(kinds, name)).length,
    maxMachineVms: limits.maxMachineVms,
    ...(apart === undefined
      ? {}
      : {
          [apart.name]: apartRunning,
          [apartLimit(apart.name)]: apartVms(limits, apart.name),
        }),
    poolMax: limits.poolMax,
    usdToday: spent.cents / 100,
    dailyUsd: limits.dailyUsd ?? null,
    stop: stopped(dir),
    pauseUntil: pause && pause > now ? pause.toISOString() : null,
    pool:
      boatConfig === undefined
        ? null
        : {
            vms: all.filter((vm) => vm.name?.startsWith(poolOf(boatConfig)) && live(vm)).length,
            free: freeVms(lines, all, poolOf(boatConfig), made?.at).length,
          },
    starts: boatConfig === undefined ? null : await starts(dir),
    snapshot:
      boatConfig === undefined || made === undefined
        ? null
        : {
            name: boatConfig.snapshot,
            at: made.at.toISOString(),
            main: made.main,
            stale: await stale(boatConfig, made.main),
          },
  }
  if (json) {
    console.log(JSON.stringify(state))
    return
  }
  for (const running of jobs) {
    console.log(
      [
        running.name,
        running.vm,
        running.age ?? "?",
        running.holder === undefined ? "no vm" : `vm ${running.holder}`,
        running.counted ? "counted" : "not counted",
      ].join("  "),
    )
  }
  console.log(`counted jobs: ${state.counted} of ${state.maxJobs}`)
  console.log(`machinery VMs: ${state.machinery} of ${state.maxMachineVms}`)
  if (apart !== undefined)
    console.log(`${apart.name} VMs: ${apartRunning} of ${apartVms(limits, apart.name)}`)
  const cap = state.dailyUsd === null ? "no limit" : `$${state.dailyUsd}`
  console.log(`today: $${state.usdToday.toFixed(2)} of ${cap}`)
  if (state.pool !== null)
    console.log(`pool VMs: ${state.pool.vms} of ${state.poolMax}, ${state.pool.free} free`)
  if (state.starts !== null) console.log(startsLine(state.starts))
  const { snapshot } = state
  if (snapshot !== null && snapshot.stale.length > 0)
    console.log(`${snapshot.name} is stale: main changed ${snapshot.stale.join(", ")}; vm snapshot`)
  if (spent.unreadable > 0)
    console.log(`${spent.unreadable} unreadable rows of jobs.jsonl not counted`)
  if (state.stop) console.log(`STOP is in ${dir}`)
  if (state.pauseUntil !== null) console.log(`paused until ${state.pauseUntil}`)
  if (pause === undefined && existsSync(join(dir, "pause-until")))
    console.log(`${dir}/pause-until is malformed: no pause holds`)
}

export async function stopAll(root: string, kinds: Kinds, onBoat: boolean): Promise<void> {
  const dir = await leadDir(root)
  stop(dir, new Date())
  say(`STOP is in ${dir}: nothing that runs a model starts until it is removed`)
  if (onBoat) for (const id of await deleteVms((name) => spends(kinds, name))) say(`deleted ${id}`)
}

const spending = z.looseObject({
  status: z.looseObject({
    spending: z.looseObject({
      days: z.array(
        z.looseObject({
          day: z.string(),
          machineDollars: z.number(),
          startDollars: z.number(),
          starts: z.number(),
        }),
      ),
    }),
  }),
})

export async function cost(root: string, json: boolean, onBoat: boolean): Promise<void> {
  const dir = await leadDir(root)
  const since = Date.now() - 24 * HOUR_MS
  const kinds: Record<string, { jobs: number; made: number; hours: number }> = {}
  const open = new Map<string, number>()
  for (const line of readJobs(dir).filter((each) => Date.parse(each.at) >= since)) {
    const kind = (kinds[kindOf(line.job)] ??= { jobs: 0, made: 0, hours: 0 })
    const from = open.get(line.job)
    if (line.event === "start") {
      open.set(line.job, Date.parse(line.at))
      kind.jobs += 1
      kind.made += line.made === false ? 0 : 1
    } else if (from !== undefined) {
      open.delete(line.job)
      kind.hours += (Date.parse(line.at) - from) / HOUR_MS
    }
  }
  const at = onBoat ? await starts(dir) : null
  const wallet = onBoat ? frames(await boat(["wallet", "--json"]).catch(() => "")).at(-1) : null
  const day = new Date().toISOString().slice(0, 10)
  const today = spending.safeParse(wallet).data?.status.spending.days.find((d) => d.day === day)
  const jobHours = Object.values(kinds).reduce((sum, kind) => sum + kind.hours, 0)
  const unexplained = at === null || at.usageHours === null ? null : at.usageHours - jobHours
  if (json) {
    console.log(JSON.stringify({ kinds, jobHours, starts: at, today: today ?? null, unexplained }))
    return
  }
  for (const [kind, { jobs, made, hours }] of Object.entries(kinds).sort(
    ([, a], [, b]) => b.made - a.made,
  )) {
    console.log(`${kind}: ${jobs} jobs, ${made} VMs made, ${hours.toFixed(1)} h`)
  }
  if (at !== null) console.log(startsLine(at))
  if (unexplained !== null)
    console.log(`VM time in 24 h: ${at?.usageHours} h, ${unexplained.toFixed(1)} h of it no job's`)
  if (today !== undefined)
    console.log(
      `today: $${today.machineDollars} of VM time, $${today.startDollars} for ${today.starts} paid starts`,
    )
}

async function variables(root: string, config: Boat, out: string, main: string) {
  if (config.setup === undefined) {
    const name = await git(root, ["config", "user.name"])
    const email = await git(root, ["config", "user.email"])
    return [
      `GIT_NAME=${quote(name)}`,
      `GIT_EMAIL=${quote(email)}`,
      `PSTACK_CHECKOUT=${quote(config.checkout)}`,
    ]
  }
  const printed = await step("the setup's variables", config.setup.prepare({ out, main }), {
    cwd: root,
    quiet: true,
  })
  const lines = printed.split("\n").filter((line) => line !== "")
  const odd = lines.find((line) => !VARIABLE.test(line))
  if (odd !== undefined) fail(`the setup's prepare printed no NAME=value line: ${odd}`)
  return lines
}

export async function snapshot(root: string, config: Boat): Promise<void> {
  const main = await git(root, ["rev-parse", "--verify", "main^{commit}"])
  const dir = mkdtempSync(join(tmpdir(), "vm-snapshot-"))
  try {
    const out = join(dir, "out")
    mkdirSync(out)
    const given = await variables(root, config, out, main)
    const script = config.setup === undefined ? OWN_SETUP : resolve(root, config.setup.script)
    const name = `${config.snapshot}-build`
    const label = `pstack-snapshot=${config.snapshot}`
    const leftover = await vmNamed(name)
    if (leftover !== undefined) {
      if (!(await listed(["--label", label])).some((each) => each.id === leftover)) {
        fail(`${name}, VM ${leftover}, is not pstack's: boat lists no label ${label} on it`)
      }
      await boat(["delete", leftover, "--yes"])
    }
    await refuseOverBudget(await leadDir(root))
    const vm = await create(
      config,
      name,
      config.snapshotType,
      undefined,
      DEFAULT_TTL_SECONDS,
      label,
    )
    say(`${name}: VM ${vm}, main at ${main.slice(0, 10)}; ${given.join(" ")}`)
    try {
      const file = join(dir, "repo.bundle")
      await git(root, ["bundle", "create", "-q", file, "main"])
      const files: readonly (readonly [string, string])[] = [
        ["repo.bundle", file],
        ["setup.sh", script],
        ...readdirSync(out).map((each) => [each, join(out, each)] as const),
      ]
      for (const [to, from] of files) {
        await sh(vm, 'mkdir -p "$HOME/job" && cat > "$HOME/job/$1"', [to], readFileSync(from))
      }
      const pid = await start(
        vm,
        `#!/bin/bash\nexport ${given.join(" ")}\nexec bash "$HOME/job/setup.sh"\n`,
      )
      const { code } = await attach(vm, pid, logOf(await leadDir(root), name))
      if (code !== 0) fail(`${script} ended with exit ${code ?? "unknown"} on ${vm}`)
      const found = await sh(
        vm,
        `export PATH=${VM_PATH}; for tool in "$@"; do if command -v "$tool" > /dev/null; then echo "$tool"; fi; done`,
        TOOLS,
      )
      const holds = TOOLS.filter((tool) => found.split("\n").includes(tool))
      await boat(["snapshot", vm, config.snapshot])
      const made = { snapshot: config.snapshot, at: new Date().toISOString(), main, holds }
      writeFileSync(join(await leadDir(root), "snapshot.json"), `${JSON.stringify(made)}\n`)
      say(`${config.snapshot} saved from ${vm}, main at ${main.slice(0, 10)}`)
    } finally {
      await remove(vm)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
