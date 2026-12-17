import { rmSync } from "node:fs"
import { hostname } from "node:os"

import { describe, readLock } from "./file-lock"
import { hold, lockPath, MERGE_LOCK, repositoryRoot } from "./repo"
import { fail, say, script } from "./step"

const USAGE = "usage: pstack lock status | take | release [--force]"

function state(path: string): { readonly line: string; readonly held: boolean } {
  const lock = readLock(path)
  if (lock === undefined) return { line: "the merge lock is free", held: false }
  const life = lock.stale
    ? "gone"
    : lock.holder?.hostname === hostname()
      ? "alive"
      : "not on this host, so not checked"
  return { line: `the merge lock is held by ${describe(lock.holder)}: ${life}`, held: !lock.stale }
}

export async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  const force = rest.includes("--force")
  if (rest.some((arg) => arg !== "--force") || (force && command !== "release")) fail(USAGE)
  const root = await repositoryRoot()
  const path = await lockPath(root, MERGE_LOCK)
  if (command === "status") {
    console.log(state(path).line)
    return
  }
  if (command === "release") {
    const now = state(path)
    if (now.held && !force) fail(`${now.line}; --force releases it all the same`, 3)
    rmSync(path, { force: true })
    say(`${now.line}; released`)
    return
  }
  if (command !== "take") fail(USAGE)
  await hold(root, MERGE_LOCK)
  say(`holding the merge lock as pid ${process.pid} until Ctrl-C or SIGTERM`)
  setInterval(() => {}, 1 << 30)
}

if (import.meta.main) await script(main)
