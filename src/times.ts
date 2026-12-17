import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { leadDir } from "./repo"

export const timesFile = async (root: string, relative: string): Promise<string> =>
  join(dirname(await leadDir(root)), relative)

export function readTimes(file: string): Readonly<Record<string, number>> {
  const parsed: unknown = (() => {
    try {
      return JSON.parse(readFileSync(file, "utf8"))
    } catch {
      return undefined
    }
  })()
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0,
    ),
  )
}

export function writeTimes(file: string, seconds: Readonly<Record<string, number>>): void {
  const times: Record<string, number> = { ...readTimes(file) }
  for (const [path, each] of Object.entries(seconds)) times[path] = Math.round(each * 1000) / 1000
  const sorted = Object.fromEntries(Object.entries(times).sort(([a], [b]) => a.localeCompare(b)))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`)
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 1)
    : ((sorted[middle - 1] ?? 1) + (sorted[middle] ?? 1)) / 2
}

export function slowestPart(
  files: readonly string[],
  times: Readonly<Record<string, number>>,
  parts: number,
): number {
  const sorted = [...files].sort()
  const sums = Array.from({ length: parts }, (_, part) => {
    const own = sorted.filter((_, at) => at % parts === part)
    const known = own.flatMap((file) => times[file] ?? [])
    const fallback = known.length === 0 ? 1 : median(known)
    return own.reduce((total, file) => total + (times[file] ?? fallback), 0)
  })
  return Math.max(0, ...sums)
}
