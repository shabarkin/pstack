import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Config } from "./config"
import { fail } from "./step"

export const GATE_EXIT = 69
const COUNTED = ["card", "shape"]
const SPENDING = ["review"]
const APART_VMS = 30
export const DEFAULT_TTL_SECONDS = 4 * 60 * 60
export const MACHINERY_TTL_SECONDS = 60 * 60
export const TTL_MARGIN_SECONDS = 30 * 60
const WINDOW_MS = 5 * 60 * 60_000
const MAX_USD = 1_000_000

export const kindOf = (name: string): string => name.split("-")[0] ?? name

export type Kinds = NonNullable<Config["jobs"]>
export const NO_KINDS: Kinds = { counted: [], spending: [] }

export const isCounted = (kinds: Kinds, name: string): boolean =>
  [...COUNTED, ...kinds.counted].includes(kindOf(name))

export const spends = (kinds: Kinds, name: string): boolean =>
  isCounted(kinds, name) || [...SPENDING, ...kinds.spending].includes(kindOf(name))

export const isApart = (kinds: Kinds, name: string): boolean =>
  kinds.apart?.kinds.includes(kindOf(name)) === true

export const apartLimit = (pool: string): string =>
  `max${pool.slice(0, 1).toUpperCase()}${pool.slice(1)}Vms`

const ceiling = z.number().int().positive()
const known = {
  maxJobs: ceiling.optional(),
  maxMachineVms: ceiling.optional(),
  dailyUsd: z.number().min(0.01).max(MAX_USD).multipleOf(0.01).optional(),
  startsPerDay: ceiling.optional(),
  poolMax: z.number().int().nonnegative().optional(),
}
const limitsFile = z
  .object(known)
  .catchall(ceiling)
  .refine(
    (given) => Object.keys(given).every((key) => key in known || /^max[A-Z]\w*Vms$/u.test(key)),
    {
      message: `a limit is one of ${Object.keys(known).join(", ")} or max<Name>Vms`,
    },
  )

export interface Limits {
  readonly maxJobs: number
  readonly maxMachineVms: number
  readonly startsPerDay: number
  readonly poolMax: number
  readonly dailyUsd?: number | undefined
  readonly apart: Readonly<Record<string, number>>
}

export const apartVms = (limits: Limits, pool: string): number =>
  limits.apart[apartLimit(pool)] ?? APART_VMS

export function readLimits(dir: string): Limits {
  const path = join(dir, "limits.json")
  const given = existsSync(path)
    ? limitsFile.safeParse(
        (() => {
          try {
            return JSON.parse(readFileSync(path, "utf8")) as unknown
          } catch {
            return undefined
          }
        })(),
      )
    : { success: true as const, data: {} }
  if (!given.success) fail(`${path} holds no limits: ${given.error?.message ?? "not JSON"}`)
  const { maxJobs = 4, maxMachineVms = 30, startsPerDay = 700, poolMax = 25, ...rest } = given.data
  const { dailyUsd, ...apart } = rest
  return { maxJobs, maxMachineVms, startsPerDay, poolMax, dailyUsd, apart }
}

export const ttlSeconds = (given?: number, otherwise = DEFAULT_TTL_SECONDS): number =>
  given === undefined ? otherwise : given + TTL_MARGIN_SECONDS

const time = z.iso.datetime({ offset: true }).pipe(z.coerce.date())

const jobLine = z.object({
  at: z.string(),
  event: z.enum(["start", "end"]),
  job: z.string(),
  card: z.string().optional(),
  type: z.string(),
  builder: z.string().optional(),
  pid: z.number().int(),
  ttl: z.number().int().optional(),
  exit: z.number().int().optional(),
  usd: z.number().optional(),
  window: z.number().optional(),
  resets: z.string().optional(),
  kept: z.boolean().optional(),
  vm: z.string().optional().catch(undefined),
  on: z.string().optional(),
  made: z.boolean().optional(),
  freed: z.boolean().optional(),
})
export type JobLine = z.infer<typeof jobLine>

export function readRows(dir: string): readonly unknown[] {
  const path = join(dir, "jobs.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((text) => {
      try {
        return [JSON.parse(text) as unknown]
      } catch {
        return []
      }
    })
}

export const readJobs = (dir: string, rows = readRows(dir)): readonly JobLine[] =>
  rows.flatMap((row) => jobLine.safeParse(row).data ?? [])

export const logOf = (dir: string, name: string): string => join(dir, "logs", "vm", `${name}.log`)

export function appendJob(dir: string, line: JobLine): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, "jobs.jsonl"), `${JSON.stringify(line)}\n`)
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

const lastOf = (lines: readonly JobLine[], take: (line: JobLine) => boolean): JobLine | undefined =>
  [...lines].reverse().find(take)

export const lastLine = (lines: readonly JobLine[], name: string): JobLine | undefined =>
  lastOf(lines, (line) => line.job === name)

export const lastStart = (lines: readonly JobLine[], name: string): JobLine | undefined =>
  lastOf(lines, (line) => line.job === name && line.event === "start")

export function heldBy(lines: readonly JobLine[], name: string, self: number): number | undefined {
  const last = lastLine(lines, name)
  return last?.event === "start" && last.pid !== self && alive(last.pid) ? last.pid : undefined
}

export const cents = (usd: number): number => Math.round(Number(`${usd.toFixed(6)}e2`))

const ended = z.object({ event: z.literal("end"), usd: z.unknown() })
const paid = z.object({ at: time, usd: z.number().min(0).max(MAX_USD), vm: jobLine.shape.vm })

export function spentToday(rows: readonly unknown[], now: Date) {
  const ends = rows.flatMap((row, index) =>
    ended.safeParse(row).data?.usd === undefined ? [] : [{ index, end: paid.safeParse(row) }],
  )
  const runs = new Map<string | number, { readonly usd: number; readonly day: string }>()
  for (const { index, end } of ends) {
    if (!end.success) continue
    const run = end.data.vm ?? index
    const { usd, day } = runs.get(run) ?? { usd: 0, day: "" }
    const at = end.data.at.toISOString().slice(0, 10)
    runs.set(run, { usd: Math.max(usd, end.data.usd), day: at > day ? at : day })
  }
  const today = now.toISOString().slice(0, 10)
  const usd = [...runs.values()].reduce((sum, run) => (run.day === today ? sum + run.usd : sum), 0)
  return { cents: cents(usd), unreadable: ends.filter(({ end }) => !end.success).length }
}

export function lastWindow(lines: readonly JobLine[], now: Date): number | undefined {
  const last = lastOf(lines, (line) => line.window !== undefined)
  if (last === undefined) return undefined
  const until =
    last.resets === undefined
      ? new Date(last.at).getTime() + WINDOW_MS
      : new Date(last.resets).getTime()
  return until > now.getTime() ? last.window : undefined
}

export const TOOLS = ["git", "jq", "curl", "claude", "codex", "agy", "tailscale"] as const

const snapshotFile = z.object({
  snapshot: z.string(),
  at: time,
  main: z.string(),
  holds: z.array(z.string()).optional(),
})

export function snapshotMade(dir: string, name: string) {
  try {
    const made = snapshotFile.safeParse(
      JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")),
    ).data
    return made?.snapshot === name ? made : undefined
  } catch {
    return undefined
  }
}

export const stopped = (dir: string): boolean => existsSync(join(dir, "STOP"))

export function pauseOf(dir: string): Date | undefined {
  const path = join(dir, "pause-until")
  try {
    return time.safeParse(statSync(path).isFile() && readFileSync(path, "utf8").trim()).data
  } catch {
    return undefined
  }
}

export function runningCounted(
  kinds: Kinds,
  lines: readonly JobLine[],
  listedNames: readonly string[],
  self: number,
): readonly string[] {
  const held = [...new Set(lines.map((line) => line.job))].filter(
    (name) => heldBy(lines, name, self) !== undefined,
  )
  return [...new Set([...listedNames, ...held])].filter((name) => isCounted(kinds, name))
}

export function runningMachinery(
  kinds: Kinds,
  lines: readonly JobLine[],
  listedNames: readonly string[],
  self: number,
): readonly string[] {
  const known = new Set(lines.map((line) => line.job))
  const held = [...known].filter((name) => heldBy(lines, name, self) !== undefined)
  return [...new Set([...listedNames.filter((name) => known.has(name)), ...held])].filter(
    (name) => !isCounted(kinds, name),
  )
}

function held(dir: string, now: Date): string | undefined {
  if (stopped(dir)) return `STOP is in ${dir}: nothing starts while it is there`
  const until = pauseOf(dir) ?? now
  return until > now ? `paused until ${until.toISOString()} (${dir}/pause-until)` : undefined
}

function capped(dir: string, { dailyUsd }: Limits, now: Date): string | undefined {
  if (dailyUsd === undefined) return undefined
  const spent = spentToday(readRows(dir), now).cents
  const refused = `today's $${(spent / 100).toFixed(2)} reach the daily limit of $${dailyUsd}`
  return spent >= cents(dailyUsd) ? refused : undefined
}

export const spendRefusal = (dir: string, now: Date): string | undefined =>
  held(dir, now) ?? capped(dir, readLimits(dir), now)

export function admission(
  dir: string,
  kinds: Kinds,
  name: string,
  listedNames: readonly string[],
  self: number,
): { readonly refused?: string; readonly wait?: string } {
  const now = new Date()
  const stop = spends(kinds, name) ? held(dir, now) : undefined
  if (stop !== undefined) return { refused: stop }
  const limits = readLimits(dir)
  const spent = spends(kinds, name) ? capped(dir, limits, now) : undefined
  if (spent !== undefined) return { refused: spent }
  if (isCounted(kinds, name)) {
    const running = runningCounted(kinds, readJobs(dir), listedNames, self)
    const refused = `${running.length} counted jobs run (${running.join(", ")}), at the limit of ${limits.maxJobs}`
    return running.length < limits.maxJobs ? {} : { refused }
  }
  const pool = isApart(kinds, name) ? kinds.apart : undefined
  const ceiling = pool === undefined ? limits.maxMachineVms : apartVms(limits, pool.name)
  const running = runningMachinery(kinds, readJobs(dir), listedNames, self).filter(
    (other) => isApart(kinds, other) === (pool !== undefined),
  )
  const wait = `${running.length} ${pool?.name ?? "machinery"} VMs run (${running.join(", ")}), at the ceiling of ${ceiling}`
  return running.length < ceiling ? {} : { wait }
}

export const MACHINERY_RECHECK_SECONDS = 30

export async function nextCheck(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  const watcher = watch(dir)
  try {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, MACHINERY_RECHECK_SECONDS * 1000)
      watcher.on("change", () => {
        clearTimeout(timer)
        done()
      })
    })
  } finally {
    watcher.close()
  }
}

export function spendOf(output: string): {
  readonly usd?: number
  readonly window?: number
  readonly resets?: Date
} {
  const dollars = [...output.matchAll(/^== [\w-]+: exit -?\d+, \$(\d+(?:\.\d+)?)/gmu)].map(
    (match) => Number(match[1]),
  )
  const window = [...output.matchAll(/\bwindow (\d+(?:\.\d+)?)%/gu)].at(-1)?.[1]
  const resets = [...output.matchAll(/\bresets (\d{4}-\d\d-\d\dT[\d:.]+Z)/gu)].at(-1)?.[1]
  const reset = resets === undefined ? undefined : new Date(resets)
  return {
    ...(dollars.length === 0 ? {} : { usd: dollars.reduce((sum, usd) => sum + usd, 0) }),
    ...(window === undefined ? {} : { window: Number(window) }),
    ...(reset === undefined || Number.isNaN(reset.getTime()) ? {} : { resets: reset }),
  }
}

export function spent(output: string): Partial<JobLine> {
  const { usd, window, resets } = spendOf(output)
  return {
    ...(usd === undefined ? {} : { usd }),
    ...(window === undefined ? {} : { window }),
    ...(resets === undefined ? {} : { resets: resets.toISOString() }),
  }
}

export function stop(dir: string, now: Date): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "STOP"), `${now.toISOString()} vm stop-all\n`)
}
