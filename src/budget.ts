import { z } from "zod"

import { fail } from "./step"
import { readLimits } from "./jobs"
import { boat, frames, refuse } from "./vm"

export const OVER_BUDGET = "PSTACK_OVER_BUDGET"

const limits = z.looseObject({
  canStart: z.boolean(),
  nextStartDollars: z.number().nullish(),
  packBalanceDollars: z.number(),
  starts: z.looseObject({ day: z.looseObject({ used: z.number(), limit: z.number() }) }),
  startWindowFull: z.looseObject({ freesAt: z.string().nullish() }).nullish(),
  last24hUsageSeconds: z.number().optional(),
})

export type Starts = Awaited<ReturnType<typeof starts>>

export async function starts(dir: string) {
  const read = limits.safeParse(frames(await boat(["limits", "--json"])).at(-1))
  if (!read.success) fail(`boat limits --json holds no start counts: ${read.error.message}`)
  const { canStart, nextStartDollars, packBalanceDollars, starts, startWindowFull } = read.data
  const budget = readLimits(dir).startsPerDay
  const usage = read.data.last24hUsageSeconds
  const nextUsd = nextStartDollars ?? null
  return {
    usageHours: usage === undefined ? null : Math.round(usage / 36) / 100,
    used: starts.day.used,
    limit: starts.day.limit,
    budget,
    nextUsd,
    walletUsd: packBalanceDollars,
    freesAt: startWindowFull?.freesAt ?? null,
    over: !canStart || starts.day.used >= budget || (nextUsd !== null && nextUsd > 0),
  }
}

export const startsLine = (at: Starts): string =>
  `starts: ${at.used} of ${at.limit} in 24 h, budget ${at.budget}, ${at.nextUsd === null ? "starts blocked" : `next start $${at.nextUsd.toFixed(2)}`}, wallet $${at.walletUsd.toFixed(2)}${at.freesAt === null ? "" : `, the window frees at ${at.freesAt}`}`

export async function overBudget(dir: string): Promise<string | undefined> {
  if (process.env[OVER_BUDGET] === "1") return undefined
  const at = await starts(dir)
  return at.over ? `${startsLine(at)}: run it on this machine or wait` : undefined
}

export async function refuseOverBudget(dir: string): Promise<void> {
  const over = await overBudget(dir)
  if (over !== undefined) refuse(over)
}
