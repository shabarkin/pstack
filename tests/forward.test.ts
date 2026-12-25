import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { forwarding, forwardsStopped, SS, standInBoat, standInCurl } from "./boat"
import { type StandInHub, startHub } from "./hub"
import { CHECKOUT, PSTACK, waitFor, writeConfig } from "./vm"
import { SUDO } from "./vm-hosts"

const GATE_EXIT = 69
const JOB = "land-gate-f"
const PROFILE = "demo-profile"
const HUB_KEY = `made-up-hub-key-${process.pid}`

let scratch: string
let root: string
let state: string
let env: Record<string, string>
let hub: StandInHub
let port: string
let strays: number[] = []

interface Ran {
  readonly status: number | null
  readonly output: string
}

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function executable(path: string, body: string): void {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "forward ")))
  root = join(scratch, "the service")
  state = join(scratch, "boat state")
  const home = join(scratch, "home")
  const bin = join(scratch, "fake bin")
  for (const folder of [root, home, bin, join(state, "vm", "job")]) {
    mkdirSync(folder, { recursive: true })
  }
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  executable(join(bin, "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT)}\n`)
  executable(join(bin, "sudo"), SUDO)
  executable(join(bin, "ss"), SS)
  executable(join(bin, "curl"), standInCurl())
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:GIT|PSTACK|ANTHROPIC|CLAUDE|CODEX|XDG)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
    PSTACK_SECRET_STORE: "file",
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "start the service"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["push", "--quiet", "origin", "main"])
  git(["clone", "--quiet", root, join(state, "vm", CHECKOUT)], scratch)
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), HUB_KEY)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test"]))
  hub = await startHub(folder)
  port = new URL(hub.url).port
  mkdirSync(join(root, ".git", "pstack"), { recursive: true })
  writeFileSync(join(root, ".git", "pstack", "sign-in.json"), JSON.stringify({ profile: PROFILE }))
  const profiles = join(home, ".config", "pstack", "profiles")
  mkdirSync(profiles, { recursive: true })
  writeFileSync(
    join(profiles, `${PROFILE}.json`),
    JSON.stringify({ hub: { transport: "forward", port: Number(port) } }),
  )
  const stored = pstack(["secret", "set", "hub-key", "--profile", PROFILE], HUB_KEY)
  if (stored.status !== 0) throw new Error(`secret set hub-key: ${stored.output}`)
})

afterEach(() => {
  hub.stop()
  for (const stray of strays) {
    try {
      process.kill(stray, "SIGKILL")
    } catch {}
  }
  strays = []
  rmSync(scratch, { recursive: true, force: true })
})

function pstack(args: readonly string[], input?: string): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input }),
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const JOB_ARGS = ["vm", "job", JOB, "main", "--sign-in", "claude", "--", "true"]

function later(): {
  readonly pid: number
  readonly output: () => string
  readonly exited: Promise<number | null>
  readonly kill: (signal: NodeJS.Signals) => void
} {
  const child = spawn(process.execPath, ["run", PSTACK, ...JOB_ARGS], { cwd: root, env })
  strays.push(child.pid ?? 0)
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)))
  return {
    pid: child.pid ?? 0,
    output: () => output,
    exited,
    kill: (signal) => child.kill(signal),
  }
}

function frames(output: string, exitCode: number): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  writeFileSync(
    join(state, "frames", JOB),
    `${JSON.stringify({ type: "stdout", data: output })}\n${JSON.stringify({ type: "exit", exitCode })}\n`,
  )
}

function hold(): void {
  mkdirSync(join(state, "hold"), { recursive: true })
  writeFileSync(join(state, "hold", JOB), "")
}

const release = (): void => rmSync(join(state, "hold", JOB), { force: true })

const text = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "")

const calls = (): readonly string[] => text(join(state, "args")).split("\n").filter(Boolean)

const forwardCalls = (): readonly string[] =>
  calls().filter((call) => call === `forward ${JOB} --reverse --local ${port}`)

const recorded = (): string => text(join(state, JOB, "job", "forward.pid")).trim()

const killed = (): readonly string[] =>
  text(join(state, "sudo"))
    .split("\n")
    .flatMap((line) => /^kill (\d+)$/u.exec(line)?.[1] ?? [])

const alive = (pid: string): boolean => {
  try {
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}

function exitsWhen(when: "once" | "always"): void {
  mkdirSync(join(state, "forward-exits"), { recursive: true })
  writeFileSync(join(state, "forward-exits", JOB), when)
}

const started = (): Promise<void> =>
  waitFor(() => existsSync(join(state, "commands")) && recorded() !== "", "the job's start")

test("a forward that exits while the job runs has its own listener freed, as root, and is started again, and the job ends 0 with no forward left running", async () => {
  frames("done\n", 0)
  hold()
  const running = later()
  await started()
  const first = recorded()
  exitsWhen("once")
  await waitFor(
    () => forwardCalls().length === 2 && recorded() !== first,
    "the second start",
    30_000,
  )
  release()
  expect(await running.exited, running.output()).toBe(0)
  expect(killed()).toEqual([first])
  expect(alive(first)).toBe(false)
  expect(forwardCalls()).toHaveLength(2)
  expect(forwardsStopped(state)).toHaveLength(1)
  expect(forwarding(state)).toEqual([])
}, 60_000)

test("a listener on the VM's port that no forward of the job recorded is never killed: the job fails before its command, naming its process, starts no forward and deletes its VM", () => {
  const pid = spawnSync("sh", ["-c", "sleep 600 >/dev/null 2>&1 & echo $!"], {
    encoding: "utf8",
  }).stdout.trim()
  strays.push(Number(pid))
  mkdirSync(join(state, "vm", "listen"), { recursive: true })
  writeFileSync(join(state, "vm", "listen", port), pid)
  frames("done\n", 0)
  const ran = pstack(JOB_ARGS)
  expect(ran.status, ran.output).toBe(1)
  expect(ran.output).toContain(`127.0.0.1:${port} on ${JOB} is held by sleep (pid ${pid})`)
  expect(alive(pid)).toBe(true)
  expect(killed()).toEqual([])
  expect(forwardCalls()).toEqual([])
  expect(calls().filter((call) => call.startsWith(`exec ${JOB} --detach`))).toEqual([])
  expect(calls()).toContain(`delete ${JOB} --yes`)
}, 60_000)

test("a forward that keeps exiting fails the job after its fifth start, saying so, with no forward left running", async () => {
  frames("done\n", 0)
  hold()
  const running = later()
  await started()
  exitsWhen("always")
  expect(await running.exited, running.output()).toBe(1)
  release()
  expect(running.output()).toContain(`boat forward ${JOB} exited after its 5th start`)
  expect(forwardCalls()).toHaveLength(5)
  expect(forwardsStopped(state)).toEqual([])
  expect(forwarding(state)).toEqual([])
}, 90_000)

test("the same command run again for a job its VM still runs attaches, frees the dead tunnel's listener its first run recorded and starts the forward, which a SIGTERM to that run stops", async () => {
  frames("done\n", 0)
  hold()
  const first = later()
  await started()
  const tunnel = recorded()
  first.kill("SIGKILL")
  await first.exited
  expect(alive(tunnel)).toBe(true)

  const again = later()
  await waitFor(() => forwardCalls().length === 2 && recorded() !== tunnel, "the second start")
  again.kill("SIGTERM")
  await again.exited
  release()
  expect(killed()).toEqual([tunnel])
  expect(alive(tunnel)).toBe(false)
  expect(calls().filter((call) => call.startsWith("new "))).toHaveLength(1)
  expect(calls()).not.toContain(`delete ${JOB} --yes`)
  await waitFor(() => forwarding(state).length === 0, "no forward running")
}, 60_000)

test("with this machine's hub down a card job exits with the gate's code before card/<id> exists and before boat new, naming its address", () => {
  hub.stop()
  const ran = pstack(["vm", "card", "demo"])
  expect(ran.status, ran.output).toBe(GATE_EXIT)
  expect(ran.output).toContain(`no answer from http://127.0.0.1:${port}`)
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  expect(calls().filter((call) => call.startsWith("new "))).toEqual([])
}, 60_000)

test("a VM probe the hub answers other than 200 through the forward fails the job before its command and stops the forward", () => {
  writeFileSync(join(state, "probe-answers"), "503")
  frames("done\n", 0)
  const ran = pstack(JOB_ARGS)
  expect(ran.status, ran.output).toBe(1)
  expect(forwardCalls()).toHaveLength(1)
  expect(calls().filter((call) => call.startsWith(`exec ${JOB} --detach`))).toEqual([])
  expect(forwardsStopped(state)).toHaveLength(1)
}, 60_000)

test("setup --hub forward --port <n>, with this machine's hub set up on that port, writes the forward with that port to the clone's profile", () => {
  rmSync(join(root, ".git", "pstack", "sign-in.json"))
  const config = join(scratch, "cliproxyapi.conf")
  writeFileSync(config, `port: ${port}\napi-keys:\n  - ${HUB_KEY}\n`, { mode: 0o600 })
  executable(
    join(scratch, "fake bin", "cliproxyapi"),
    `#!/bin/sh\necho '  -config string (default "${config}")' >&2\n`,
  )
  pstack(["secret", "set", "hub-key", "--profile", "other-profile"], HUB_KEY)
  pstack(["setup", "--hub", "forward", "--port", port, "--profile", "other-profile"])
  expect(JSON.parse(text(join(root, ".git", "pstack", "sign-in.json")))).toEqual({
    profile: "other-profile",
  })
  const written = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles", "other-profile.json")
  expect(JSON.parse(text(written))).toEqual({
    hub: { transport: "forward", port: Number(port) },
  })
}, 60_000)
