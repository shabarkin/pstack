import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { flakes, readResults } from "./junit"
import type { Ran } from "./step"

export const CHECKS = "checks"
const ERROR_LINES = 5

export interface Done {
  readonly name: string
  readonly lane: Ran
  readonly results: string | undefined
  readonly why?: string | undefined
}

export interface Failure {
  readonly lane: string
  readonly file: string | null
  readonly test: string | null
  readonly error: string
  readonly log: string | null
  readonly cards?: readonly string[]
}

const said = (lines: readonly string[]): readonly string[] =>
  lines.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)

export const textOf = ({ lane }: Done): string =>
  lane.log !== undefined && existsSync(lane.log)
    ? readFileSync(lane.log, "utf8")
    : `${lane.stdout}${lane.stderr}`

const ERROR = /\b(?:error|\w*Error|panicked)\b/u

function errorIn(lines: readonly string[]): string | undefined {
  const at = lines.findIndex((line) => ERROR.test(line))
  return at < 0 ? undefined : said(lines.slice(at)).slice(0, ERROR_LINES).join("\n")
}

const endOf = (lines: readonly string[]): string => said(lines).slice(-ERROR_LINES).join("\n")

interface Named {
  readonly file: string | null
  readonly test: string
  readonly error: string
}

function failedChecks(text: string): readonly Named[] {
  const failed: Named[] = []
  let lines: string[] = []
  for (const line of text.split("\n")) {
    const named = /^FAILED: (.+, exit \d+)$/u.exec(line)?.[1]
    if (named !== undefined) {
      const test = named.replace(/, exit (\d+)$/u, ": exit $1")
      failed.push({ file: null, test, error: errorIn(lines) ?? endOf(lines) })
    }
    if (named !== undefined || line.startsWith("== ")) lines = []
    else lines.push(line)
  }
  return failed
}

function loggedFailures(text: string): readonly Named[] {
  const failed = new Map<string, Named>()
  let file: string | null = null
  let lines: string[] = []
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    const header = /^(\S+\.test\.[cm]?[jt]sx?):$/u.exec(line)?.[1]
    const [, verdict, test] =
      /^\((pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+m?s\])?$/u.exec(line) ?? []
    const key = JSON.stringify([file, test])
    if (verdict === "fail" && test !== undefined && !failed.has(key)) {
      failed.set(key, { file, test, error: errorIn(lines) ?? "" })
    }
    if (header !== undefined) file = header
    if (header !== undefined || verdict !== undefined) lines = []
    else lines.push(raw)
  }
  return [...failed.values()]
}

function failedTests(done: Done, text: string): readonly Named[] {
  const logged = loggedFailures(text)
  const read = done.results === undefined ? undefined : readResults(done.results)
  if (typeof read !== "object") return logged
  const failed = read.last.filter(({ verdict }) => verdict === "failed")
  if (failed.length > 0) {
    return failed.map(({ file, name: test, error = "" }) => ({
      file,
      test,
      error:
        logged.find((each) => each.test === test && (each.file ?? file) === file)?.error || error,
    }))
  }
  const flaky = flakes(read)
  return logged.filter(
    ({ file, test }) => !flaky.some((flake) => flake.name === test && flake.file === file),
  )
}

export function failuresOf(done: Done): readonly Failure[] {
  const text = textOf(done)
  const named = done.name === CHECKS ? failedChecks(text) : failedTests(done, text)
  const unnamed = {
    file: null,
    test: null,
    error: done.why ?? endOf(text.split("\n")),
  }
  const log = done.lane.log ?? null
  return (named.length === 0 ? [unnamed] : named).map((each) => ({ lane: done.name, ...each, log }))
}

const fileIn = (logs: string): string => join(logs, "failures.json")

export const clearFailures = (logs: string): void => rmSync(fileIn(logs), { force: true })

export function writeFailures(logs: string, commit: string, failures: readonly Failure[]): string {
  const file = fileIn(logs)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ commit, failures }, null, 2)}\n`)
  return file
}
