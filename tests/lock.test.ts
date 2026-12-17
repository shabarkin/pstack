import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")

let root: string
let env: Record<string, string>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pstack lock "))
  env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  }
  spawnSync("git", ["init", "--quiet", root], { env })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const pstack = (...args: readonly string[]) => {
  const ran = spawnSync(process.execPath, [PSTACK, ...args], { cwd: root, env, encoding: "utf8" })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

test("pstack lock status names the merge lock's holder and whether it lives, release refuses a live one without --force, and take takes over a dead holder's lock and holds it until stopped, refusing a second taker with 3", async () => {
  const lock = join(root, ".git", "pstack", "merge-lock")
  const holder = (pid: number) =>
    JSON.stringify({
      pid,
      hostname: hostname(),
      command: "land.ts batch",
      since: "2026-11-19T10:00:00Z",
    })
  expect(pstack("lock", "status").status).toBe(0)

  mkdirSync(join(lock, ".."), { recursive: true })
  writeFileSync(lock, holder(process.pid))
  const live = pstack("lock", "status")
  expect(live.output).toContain(`pid ${process.pid}`)
  expect(live.output).toContain("alive")
  expect(pstack("lock", "release").status).toBe(3)
  expect(existsSync(lock)).toBe(true)
  expect(pstack("lock", "release", "--force").status).toBe(0)
  expect(existsSync(lock)).toBe(false)

  const gone = spawnSync("true").pid
  writeFileSync(lock, holder(gone))
  expect(pstack("lock", "status").output).toContain("gone")
  expect(pstack("lock", "release").status).toBe(0)
  expect(existsSync(lock)).toBe(false)

  writeFileSync(lock, holder(gone))
  const taker = Bun.spawn([process.execPath, PSTACK, "lock", "take"], {
    cwd: root,
    env,
    stdout: "ignore",
    stderr: "ignore",
  })
  const heldBy = () => (existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")).pid : undefined)
  for (let tries = 0; tries < 200 && heldBy() !== taker.pid; tries += 1) await Bun.sleep(50)
  expect(heldBy()).toBe(taker.pid)
  expect(pstack("lock", "take").status).toBe(3)
  taker.kill("SIGTERM")
  await taker.exited
  expect(existsSync(lock)).toBe(false)
}, 30_000)
