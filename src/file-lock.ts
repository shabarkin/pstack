import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"

export interface Holder {
  readonly pid: number
  readonly hostname: string
  readonly command: string
  readonly since: string
}

export class LockHeld extends Error {
  readonly exitCode = 3
}

const code = (error: unknown): unknown => (error as NodeJS.ErrnoException).code

function holderOf(text: string): Holder | undefined {
  try {
    const held = JSON.parse(text) as Holder
    const named = [held.hostname, held.command, held.since].every((f) => typeof f === "string")
    return Number.isInteger(held.pid) && held.pid >= 0 && named ? held : undefined
  } catch {
    return undefined
  }
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    return code(error) !== "ESRCH"
  }
}

export function readLock(path: string) {
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if (code(error) === "ENOENT") return undefined
  }
  const holder = holderOf(text)
  return { text, holder, stale: holder?.hostname === hostname() && !alive(holder.pid) }
}

export const describe = (holder: Holder | undefined): string =>
  holder === undefined
    ? "a process its file does not name"
    : `pid ${holder.pid} (${holder.command}) on ${holder.hostname} since ${holder.since}`

const beside = (path: string, suffix: string): string =>
  join(dirname(path), `.${basename(path)}.${process.pid}.${suffix}`)

function moveTo(from: string, to: string): boolean {
  try {
    linkSync(from, to)
    return true
  } catch (error) {
    if (code(error) === "EEXIST") return false
    throw error
  } finally {
    rmSync(from, { force: true })
  }
}

function clear(path: string, stale: string): void {
  const aside = beside(path, "stale")
  try {
    renameSync(path, aside)
  } catch (error) {
    if (code(error) !== "ENOENT") throw error
    return
  }
  if (readFileSync(aside, "utf8") === stale) rmSync(aside)
  else moveTo(aside, path)
}

export function takeLock(path: string): () => void {
  const words = process.argv.slice(2)
  const flag = words.findIndex((word) => word.startsWith("-"))
  const command = [basename(process.argv[1] ?? ""), ...words.slice(0, flag < 0 ? undefined : flag)]
  const text = JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    command: command.join(" "),
    since: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
  })
  mkdirSync(dirname(path), { recursive: true })
  for (;;) {
    const lock = readLock(path)
    if (lock?.stale === true) clear(path, lock.text)
    else if (lock !== undefined) {
      throw new LockHeld(`the lock ${path} is held by ${describe(lock.holder)}`)
    } else {
      writeFileSync(beside(path, "new"), text)
      if (moveTo(beside(path, "new"), path)) {
        return () => {
          if (readLock(path)?.text === text) rmSync(path, { force: true })
        }
      }
    }
  }
}
