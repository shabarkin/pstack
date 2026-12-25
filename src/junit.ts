import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export interface Case {
  readonly file: string
  readonly name: string
  readonly verdict: "passed" | "failed" | "skipped"
  readonly seconds: number
  readonly error?: string
}

export interface Results {
  readonly first: readonly Case[]
  readonly last: readonly Case[]
}

const FIRST = /\.junit\.xml$/u
const RERUN = /\.rerun\.junit\.xml$/u
const UNREAD = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/gu
const TAG =
  /<(\/?)(testsuites|testsuite|testcase|failure|error|skipped)\b((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/gu
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

const decode = (text: string): string =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/gu, (whole, entity: string) =>
    entity.startsWith("#x")
      ? String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
      : entity.startsWith("#")
        ? String.fromCodePoint(Number(entity.slice(1)))
        : (ENTITIES[entity] ?? whole),
  )

const keyOf = ({ file, name }: Case): string => JSON.stringify([file, name])

export function junitCases(xml: string): readonly Case[] | undefined {
  const suites: Readonly<Record<string, string>>[] = []
  const cases = new Map<string, Case>()
  let open: Case | undefined
  let rooted = false
  const close = () => {
    if (open === undefined) return
    const had = cases.get(keyOf(open))
    const verdict = had?.verdict === "failed" ? "failed" : open.verdict
    const error = had?.error ?? open.error
    const seconds = (had?.seconds ?? 0) + open.seconds
    cases.set(keyOf(open), { ...open, verdict, seconds, ...(error === undefined ? {} : { error }) })
    open = undefined
  }
  for (const [, end, tag, attributes = "", empty] of xml.replace(UNREAD, "").matchAll(TAG)) {
    const of = Object.fromEntries(
      [...attributes.matchAll(ATTRIBUTE)].map(([, name, one, other]) => [
        name,
        decode(one ?? other ?? ""),
      ]),
    )
    rooted ||= tag === "testsuites" || tag === "testsuite"
    if (tag === "testsuite") {
      if (end !== "/") suites.push(of)
      if (end === "/" || empty === "/") suites.pop()
    } else if (tag === "testcase") {
      if (end === "/") close()
      else {
        close()
        const seconds = Number(of.time ?? 0)
        open = {
          file: of.file ?? suites[0]?.file ?? suites[0]?.name ?? "",
          name: [...suites.slice(1).map((suite) => suite.name ?? ""), of.name ?? ""].join(" > "),
          verdict: "passed",
          seconds: Number.isFinite(seconds) ? seconds : 0,
        }
        if (empty === "/") close()
      }
    } else if (open !== undefined && end !== "/") {
      const verdict = tag === "skipped" ? "skipped" : "failed"
      const error = verdict === "failed" ? of.message : undefined
      if (open.verdict !== "failed") {
        open = { ...open, verdict, ...(error === undefined ? {} : { error }) }
      }
    }
  }
  close()
  return rooted ? [...cases.values()] : undefined
}

export function readResults(folder: string): Results | string {
  const names = existsSync(folder) ? readdirSync(folder).filter((name) => FIRST.test(name)) : []
  if (names.length === 0) return `${folder} holds no JUnit`
  const read = (rerun: boolean): readonly Case[] | string => {
    const cases: Case[] = []
    for (const name of names.filter((each) => RERUN.test(each) === rerun).sort()) {
      const held = junitCases(readFileSync(join(folder, name), "utf8"))
      if (held === undefined) return `${join(folder, name)} does not read as JUnit`
      cases.push(...held)
    }
    return cases
  }
  const [first, rerun] = [read(false), read(true)]
  if (typeof first === "string") return first
  if (typeof rerun === "string") return rerun
  const last = new Map(first.map((each) => [keyOf(each), each]))
  for (const each of rerun) last.set(keyOf(each), each)
  return { first, last: [...last.values()] }
}

export function flakes(results: Results): readonly Case[] {
  const last = new Map(results.last.map((each) => [keyOf(each), each]))
  return results.first.filter(
    (each) => each.verdict === "failed" && last.get(keyOf(each))?.verdict === "passed",
  )
}

const SUITE_OPEN = /<testsuite\b((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/gu

export function fileSeconds(folder: string): Readonly<Record<string, number>> {
  const names = existsSync(folder) ? readdirSync(folder).sort() : []
  const reruns = names.filter((name) => RERUN.test(name))
  const read = reruns.length > 0 ? reruns : names.filter((name) => FIRST.test(name))
  const files: Record<string, number> = {}
  for (const name of read) {
    const xml = readFileSync(join(folder, name), "utf8").replace(UNREAD, "")
    for (const [, attributes = ""] of xml.matchAll(SUITE_OPEN)) {
      const of = Object.fromEntries(
        [...attributes.matchAll(ATTRIBUTE)].map(([, key, one, other]) => [key, one ?? other ?? ""]),
      )
      const time = Number(of.time ?? 0)
      if (of.file !== undefined && of.name === of.file) {
        files[decode(of.file)] = Number.isFinite(time) ? time : 0
      }
    }
  }
  return files
}

export function failedRun(results: Results): string | undefined {
  const count = (verdict: Case["verdict"]) =>
    results.last.filter((each) => each.verdict === verdict).length
  const [passed, failed, skipped] = [count("passed"), count("failed"), count("skipped")]
  if (passed > 0 && failed === 0 && skipped === 0) return undefined
  return `JUnit: ${passed} passed, ${failed} failed, ${skipped} skipped`
}
