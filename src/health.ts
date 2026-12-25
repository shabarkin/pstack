import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import type { Config } from "./config"
import { alive, type JobLine, lastLine, logOf, readJobs } from "./jobs"
import { itemLine, items } from "./readiness"
import { leadDir } from "./repo"
import { type Answer, codexItem, signInOf } from "./sign-in"
import { say } from "./step"

const QUIET_MS = 20 * 60_000
const RECENT_MS = 24 * 60 * 60_000
export const CARD_RESULTS: ReadonlySet<number> = new Set([0, 2, 75])
const EXIT_LINE = /^== exit -?\d+$/mu

export interface KnownFailure {
  readonly symptom: string
  readonly cause: string
  readonly fix: string
}

const cells = (line: string): readonly string[] =>
  line
    .trim()
    .replace(/^\|/u, "")
    .replace(/(?<!\\)\|$/u, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim().replaceAll("\\|", "|"))

export function knownFailures(root: string, table: string): readonly KnownFailure[] {
  const path = join(root, table)
  if (!existsSync(path)) return []
  const lines = readFileSync(path, "utf8").split("\n")
  const at = lines.findIndex((line) => line.trim() === "### Known failures")
  if (at < 0) return []
  const after = lines.slice(at + 1)
  const end = after.findIndex((line) => /^#{1,3} /u.test(line))
  const rows = (end < 0 ? after : after.slice(0, end))
    .filter((line) => line.trim().startsWith("|"))
    .map(cells)
  const [header = [], , ...body] = rows
  const column = (name: string) => header.indexOf(name)
  const [symptom, cause, fix] = [column("Symptom"), column("Cause"), column("Fix")]
  return body.map((row) => ({
    symptom: row[symptom] ?? "",
    cause: row[cause] ?? "",
    fix: row[fix] ?? "",
  }))
}

const quoted = (text: string): readonly string[] =>
  [...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "")

export function matches(symptom: string, log: string): boolean {
  const [present = "", absent = ""] = symptom.split(/\s+with no\s+/u)
  const wanted = quoted(present)
  if (wanted.length === 0) return false
  const held = (text: string) => log.includes(text)
  const found = /`\s+and\s+`/u.test(present) ? wanted.every(held) : wanted.some(held)
  return found && !quoted(absent).some(held)
}

export function matching(table: readonly KnownFailure[], path: string): readonly KnownFailure[] {
  if (!existsSync(path)) return []
  const log = readFileSync(path, "utf8")
  return table.filter((row) => matches(row.symptom, log))
}

export function sayKnown(root: string, table: string, path: string | undefined): void {
  if (path === undefined) return
  for (const row of matching(knownFailures(root, table), path)) {
    say(`known failure ${row.symptom} in ${path}: ${row.fix}`)
  }
}

export const probeLine = (probe: Answer): string =>
  `${probe.status === null ? "no answer" : probe.status} in ${probe.ms} ms`

function quietFor(start: JobLine, log: string, now: number): number {
  const started = new Date(start.at).getTime()
  const written = existsSync(log) ? statSync(log).mtimeMs : 0
  return now - Math.max(started, written)
}

function hasResult(end: JobLine, log: string): boolean {
  const text = existsSync(log) ? readFileSync(log, "utf8") : ""
  if (!EXIT_LINE.test(text)) return false
  return end.card === undefined || (end.exit !== undefined && CARD_RESULTS.has(end.exit))
}

export async function setupItems(root: string, config: Config) {
  const runner = config.card.runner
  const boat = runner === "boat" ? config.runners.boat : undefined
  const signIn = boat === undefined ? undefined : await signInOf(root, ["claude"])
  const codex = boat === undefined ? undefined : await codexItem(root)
  const setup = [
    ...(await items(root, runner, config.runners.boat, undefined, signIn?.tools)),
    ...(signIn === undefined ? [] : [signIn.item]),
    ...(codex === undefined ? [] : [codex]),
  ]
  return { signIn, setup }
}

export async function health(root: string, config: Config, json: boolean): Promise<number> {
  const dir = await leadDir(root)
  const { signIn, setup } = await setupItems(root, config)
  const now = Date.now()
  const table = knownFailures(root, config.knownFailures)
  const hub = {
    url: signIn?.url ?? null,
    status: signIn?.answer?.status ?? null,
    ms: signIn?.answer?.ms ?? null,
    ok: signIn === undefined || signIn.placing !== undefined,
  }
  const lines = readJobs(dir)
  const recent = [...new Set(lines.map((line) => line.job))].flatMap((job) => {
    const last = lastLine(lines, job)
    return last !== undefined && now - new Date(last.at).getTime() <= RECENT_MS ? [last] : []
  })
  const stalled = recent.flatMap((last) => {
    const log = logOf(dir, last.job)
    const quiet = quietFor(last, log, now)
    return last.event === "start" && alive(last.pid) && quiet > QUIET_MS
      ? [
          {
            job: last.job,
            quietMinutes: Math.floor(quiet / 60_000),
            log,
            known: matching(table, log),
          },
        ]
      : []
  })
  const failed = recent.flatMap((last) => {
    const log = logOf(dir, last.job)
    const lost = last.event === "start" && !alive(last.pid)
    return lost || (last.event === "end" && !hasResult(last, log))
      ? [
          {
            job: last.job,
            ...(last.exit === undefined ? {} : { exit: last.exit }),
            log,
            known: matching(table, log),
          },
        ]
      : []
  })
  const healthy =
    setup.every((each) => each.ok) && hub.ok && stalled.length === 0 && failed.length === 0
  if (json) {
    console.log(JSON.stringify({ healthy, setup, hub, stalled, failed }))
    return healthy ? 0 : 1
  }
  for (const each of setup) console.log(itemLine(each))
  const keyed = signIn?.answer
  const answer =
    keyed === undefined
      ? "not probed"
      : `${probeLine(keyed)} to the profile's hub-key${hub.ok ? ", models for claude" : ""}`
  if (signIn?.url !== undefined) console.log(`hub ${signIn.url}: ${answer}`)
  const knownLines = (known: readonly KnownFailure[]) => {
    for (const row of known) console.log(`  known failure ${row.symptom}: ${row.fix}`)
  }
  for (const job of stalled) {
    console.log(`stalled ${job.job}: no new line for ${job.quietMinutes} min (${job.log})`)
    knownLines(job.known)
  }
  for (const job of failed) {
    const exit = job.exit === undefined ? "" : `, exit ${job.exit}`
    console.log(`failed ${job.job}: ended with no result${exit} (${job.log})`)
    knownLines(job.known)
  }
  console.log(healthy ? "healthy" : "not healthy")
  return healthy ? 0 : 1
}
