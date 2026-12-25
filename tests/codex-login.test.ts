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

import { standInBoat } from "./boat"
import { chatgptLogin, CODEX } from "./codex"
import { inTerminal } from "./terminal"
import { CHECKOUT, PSTACK, waitFor, writeConfig } from "./vm"

const GATE_EXIT = 69
const PROFILE = "clone-a"
const DAY = 24 * 60 * 60
const PASSED =
  "== build: exit 0, 12 input tokens\nbuilt\n== review-1: exit 0, $0.5, 3 turns\nREVIEW-VERDICT: PASS\n"
const CONSENT =
  "Your Codex login is an API key, which works until you revoke it. Copy it to each codex job's VM? [y/N] "

let scratch: string
let root: string
let state: string
let calls: string
let codexHome: string
let env: Record<string, string>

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

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "codex login ")))
  state = join(scratch, "boat state")
  calls = join(scratch, "codex calls")
  const home = join(scratch, "home")
  codexHome = join(home, ".codex")
  const bin = join(scratch, "fake bin")
  for (const folder of [codexHome, bin, calls, join(state, "vm", "job")]) {
    mkdirSync(folder, { recursive: true })
  }
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  executable(join(bin, "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT)}\n`)
  executable(join(bin, "codex"), CODEX)
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !/^(?:GIT|PSTACK|ANTHROPIC|CLAUDE|CODEX|OPENAI|XDG)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: codexHome,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
    PSTACK_SECRET_STORE: "file",
    FAKE_CODEX: calls,
  }
  root = join(scratch, "the service")
  mkdirSync(root)
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "start the service"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["push", "--quiet", "origin", "main"])
  mkdirSync(join(root, ".git", "pstack"))
  writeFileSync(join(root, ".git", "pstack", "limits.json"), JSON.stringify({ poolMax: 0 }))
  writeFileSync(join(root, ".git", "pstack", "sign-in.json"), JSON.stringify({ profile: PROFILE }))
  git(["clone", "--quiet", root, join(state, "vm", CHECKOUT)], scratch)
  signIn({ logins: ["claude", "codex"] })
  const token = spawnSync(
    process.execPath,
    ["run", PSTACK, "secret", "set", "claude-token", "--profile", PROFILE],
    { cwd: root, env, input: `made-up-claude-token-${process.pid}`, encoding: "utf8" },
  )
  if (token.status !== 0) throw new Error(`secret set claude-token: ${token.stderr}`)
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function signIn(profile: unknown): void {
  const folder = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, `${PROFILE}.json`), JSON.stringify(profile), { mode: 0o600 })
}

const profileHeld = (): unknown =>
  JSON.parse(
    readFileSync(join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles", `${PROFILE}.json`), "utf8"),
  )

const userFile = (): string => join(codexHome, "auth.json")

function userLogin(login: unknown): string {
  const text = `${JSON.stringify(login, null, 2)}\n`
  writeFileSync(userFile(), text)
  return text
}

const now = (): number => Math.floor(Date.now() / 1000)

function frames(name: string, output: string): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  writeFileSync(
    join(state, "frames", name),
    `${JSON.stringify({ type: "stdout", data: output })}\n${JSON.stringify({ type: "exit", exitCode: 0 })}\n`,
  )
}

function vm(args: readonly string[]): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

function vmLater(args: readonly string[]) {
  const child = spawn(process.execPath, ["run", PSTACK, "vm", ...args], { cwd: root, env })
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  const status = new Promise<number | null>((done) => child.once("close", done))
  return { status, output: () => output }
}

const recorded = (): readonly string[] =>
  existsSync(join(calls, "calls"))
    ? readFileSync(join(calls, "calls"), "utf8").trim().split("\n")
    : []

const renewals = (): number =>
  recorded().filter((call) => call === 'account/read {"refreshToken":true}').length

const copyOn = (name: string): unknown =>
  JSON.parse(readFileSync(join(state, name, "job", "codex", "auth.json"), "utf8"))

const made = (): readonly string[] =>
  (existsSync(join(state, "args")) ? readFileSync(join(state, "args"), "utf8") : "")
    .split("\n")
    .flatMap((call) => /^new .*--name (\S+)/u.exec(call)?.[1] ?? [])

const jobLines = (): readonly string[] => {
  const file = join(root, ".git", "pstack", "jobs.jsonl")
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []
}

function beforeAnyVm(id: string): void {
  expect([git(["branch", "--list", `card/${id}`]), jobLines(), made()]).toEqual(["", [], []])
}

const renewedTokens = (): { readonly access_token: string; readonly refresh_token: string } =>
  (JSON.parse(readFileSync(userFile(), "utf8")) as { tokens: never }).tokens

test("a codex/<model> card job whose Codex login has under half its life left renews it here once through codex app-server, account/read asking refreshToken, before its VM is made, and the VM's ~/job/codex/auth.json holds the token codex renewed with an empty refresh token", () => {
  userLogin(chatgptLogin(now() - 6 * DAY, now() + 4 * DAY, "aging"))
  writeFileSync(join(calls, "renews for"), String(10 * DAY))
  frames("card-demo", PASSED)
  const ran = vm(["card", "demo", "--builder", "codex/gpt-test"])
  expect(ran.status, ran.output).toBe(0)
  expect(recorded()).toEqual([
    "app-server",
    'initialize {"clientInfo":{"name":"pstack","version":"1"}}',
    "initialized",
    'account/read {"refreshToken":true}',
  ])
  const renewed = renewedTokens()
  expect(renewed.access_token).toContain(".")
  expect(copyOn("card-demo")).toEqual({
    auth_mode: "chatgpt",
    tokens: { ...renewed, refresh_token: "" },
  })
}, 60_000)

test("two codex/<model> card jobs started at once with a login due for renewal renew it once: the second waits for the first's lock, reads the renewed file under it and runs no codex app-server, and both VMs hold the renewed token", async () => {
  userLogin(chatgptLogin(now() - 6 * DAY, now() + 4 * DAY, "aging"))
  writeFileSync(join(calls, "renews for"), String(10 * DAY))
  writeFileSync(join(calls, "hold"), "")
  frames("card-demo", PASSED)
  frames("card-other", PASSED)
  const first = vmLater(["card", "demo", "--builder", "codex/gpt-test"])
  await waitFor(() => renewals() === 1, "the first job's account/read")
  const second = vmLater(["card", "other", "--builder", "codex/gpt-test"])
  await waitFor(
    () => second.output().includes("the Codex login: waiting for its renewal"),
    "the second job waiting for the renewal's lock",
  )
  writeFileSync(join(calls, "go"), "")
  expect([await first.status, await second.status], first.output() + second.output()).toEqual([
    0, 0,
  ])
  expect(renewals()).toBe(1)
  expect(recorded().filter((call) => call === "app-server")).toHaveLength(1)
  const placed = { auth_mode: "chatgpt", tokens: { ...renewedTokens(), refresh_token: "" } }
  expect([copyOn("card-demo"), copyOn("card-other")]).toEqual([placed, placed])
}, 60_000)

test("a renewal that leaves the Codex login unchanged, or renews it to less than the job's time to live and 30 minutes, refuses the codex/<model> card job with the gate's code before card/<id> exists, its start line and boat new, naming codex login; the user's file stays as codex left it", () => {
  frames("card-demo", PASSED)
  const aging = userLogin(chatgptLogin(now() - 6 * DAY, now() + 4 * DAY, "aging"))
  const unchanged = vm(["card", "demo", "--builder", "codex/gpt-test"])
  expect(unchanged.status, unchanged.output).toBe(GATE_EXIT)
  expect(unchanged.output).toContain("; next: codex login")
  expect(renewals()).toBe(1)
  expect(readFileSync(userFile(), "utf8")).toBe(aging)
  beforeAnyVm("demo")

  writeFileSync(join(calls, "renews for"), String(4 * 60 * 60))
  const short = vm(["card", "demo", "--builder", "codex/gpt-test"])
  expect(short.status, short.output).toBe(GATE_EXIT)
  expect(short.output).toContain("; next: codex login")
  expect(renewals()).toBe(2)
  expect(readFileSync(userFile(), "utf8")).not.toBe(aging)
  beforeAnyVm("demo")
}, 60_000)

test("an API-key Codex login refuses a codex job, naming pstack setup --logins claude,codex, until setup in a terminal asks for consent and y keeps it in the profile, where setup --logins claude,codex run again leaves it; the job's VM then holds only auth_mode and OPENAI_API_KEY in ~/job/codex/auth.json, and the key its command prints reaches no log here", async () => {
  const key = `made-up-openai-key-${process.pid}`
  userLogin({ auth_mode: "apikey", OPENAI_API_KEY: key, tokens: null, last_refresh: null })
  const printing = [
    "sh",
    "-c",
    String.raw`sed -n 's/.*"OPENAI_API_KEY": "\([^"]*\)".*/key \1/p' "$HOME/job/codex/auth.json"`,
  ]
  const job = ["job", "land-gate-k", "main", "--sign-in", "claude,codex", "--"]
  const refused = vm([...job, ...printing])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).toContain("; next: pstack setup --logins claude,codex")
  expect([jobLines(), made()]).toEqual([[], []])

  const asked = inTerminal([process.execPath, "run", PSTACK, "setup", "--logins", "claude,codex"], {
    cwd: root,
    env,
  })
  await asked.shows(CONSENT)
  asked.type("y\r")
  await asked.exited
  asked.close()
  expect(asked.output()).not.toContain(key)
  expect(profileHeld()).toEqual({ logins: ["claude", "codex"], codexApiKey: true })
  const again = spawnSync(process.execPath, ["run", PSTACK, "setup", "--logins", "claude,codex"], {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  expect(again.stdout).not.toContain(CONSENT)
  expect(profileHeld()).toEqual({ logins: ["claude", "codex"], codexApiKey: true })

  const ran = vm([...job, ...printing])
  expect(ran.status, ran.output).toBe(0)
  expect(copyOn("land-gate-k")).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: key })
  const onVm = readFileSync(join(state, "land-gate-k", ".ascii", "processes", "42.log"), "utf8")
  expect(onVm).toContain(`key ${key}\n`)
  const log = readFileSync(join(root, ".git", "pstack", "logs", "vm", "land-gate-k.log"), "utf8")
  expect(log).toContain("key ***\n")
  expect(log).not.toContain(key)
  expect(recorded()).toEqual([])
}, 60_000)

test("in a terminal, setup's login copies, answer 3, offer this machine's ChatGPT Codex login, naming its file, and Enter adds codex to the profile's logins without running codex app-server for a login with its life ahead", async () => {
  signIn({ logins: ["claude"] })
  userLogin(chatgptLogin(now() - 60, now() + 10 * DAY, "fresh"))
  const asked = inTerminal([process.execPath, "run", PSTACK, "setup"], { cwd: root, env })
  await asked.shows(`Keep the VMs' sign-in (login copies for claude, profile ${PROFILE})? [Y/n] `)
  asked.type("n\r")
  await asked.shows("Choose 1, 2 or 3 [3]: ")
  asked.type("3\r")
  await asked.shows(
    `Copy your Codex login (${userFile()}) to codex jobs, without its refresh token? [Y/n] `,
  )
  asked.type("\r")
  await asked.exited
  asked.close()
  expect(profileHeld()).toEqual({ logins: ["claude", "codex"] })
  expect(recorded()).toEqual([])
}, 60_000)

test("in a terminal, setup's login copies, answer 3, with no Codex login on this machine print nothing of Codex after the choice and keep the profile's logins to claude", async () => {
  signIn({ logins: ["claude"] })
  const asked = inTerminal([process.execPath, "run", PSTACK, "setup"], { cwd: root, env })
  await asked.shows(`Keep the VMs' sign-in (login copies for claude, profile ${PROFILE})? [Y/n] `)
  asked.type("n\r")
  await asked.shows("Choose 1, 2 or 3 [3]: ")
  asked.type("3\r")
  await asked.exited
  asked.close()
  // why: the scratch folder's own name, in the paths setup prints, holds "codex login"
  const chosen = asked.output().split("Choose 1, 2 or 3").at(-1)?.replaceAll(scratch, "") ?? ""
  expect(chosen).not.toMatch(/codex/iu)
  expect(profileHeld()).toEqual({ logins: ["claude"] })
}, 60_000)

test("with no Codex login, setup --logins claude,codex keeps codex in the profile and exits 1 naming codex login, then pstack setup --logins claude,codex, which run after the login keeps codex with the Codex login ready", () => {
  const setUp = (): Ran => {
    const ran = spawnSync(process.execPath, ["run", PSTACK, "setup", "--logins", "claude,codex"], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
  }
  const missing = setUp()
  expect(missing.status, missing.output).toBe(1)
  expect(missing.output.split("\n")).toContain(
    `missing the Codex login: no Codex login at ${userFile()}; next: codex login, then pstack setup --logins claude,codex`,
  )
  expect(profileHeld()).toEqual({ logins: ["claude", "codex"] })

  userLogin(chatgptLogin(now() - 60, now() + 10 * DAY, "fresh"))
  const kept = setUp()
  expect(profileHeld()).toEqual({ logins: ["claude", "codex"] })
  const codex = kept.output.split("\n").filter((line) => line.includes("the Codex login"))
  expect(codex, kept.output).toHaveLength(1)
  expect(codex[0]).toStartWith(`the Codex login: a ChatGPT login at ${userFile()}`)
  expect(kept.status, kept.output).toBe(0)
}, 60_000)

test("pstack vm health reports the Codex login's remaining life, the access token's exp, as its item, and makes no codex app-server call even when the login is due for renewal", () => {
  const exp = now() + 4 * DAY
  const aging = userLogin(chatgptLogin(now() - 6 * DAY, exp, "aging"))
  writeFileSync(join(calls, "renews for"), String(10 * DAY))
  const ran = vm(["health", "--json"])
  const health = JSON.parse(ran.output.trim().split("\n").at(-1) ?? "{}") as {
    setup: readonly { item: string; ok: boolean; detail: string }[]
  }
  const item = health.setup.find((each) => each.item === "the Codex login")
  expect(item?.ok, ran.output).toBe(true)
  expect(item?.detail).toContain(new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z"))
  expect(recorded()).toEqual([])
  expect(readFileSync(userFile(), "utf8")).toBe(aging)
}, 60_000)

test("a Codex login whose renewal leaves it unchanged leaves setup not ready, exit 1, naming codex login, then pstack setup --logins claude,codex, and health, running no codex app-server, names the same gap with exit 1 until codex login writes a fresh login", () => {
  userLogin(chatgptLogin(now() - 6 * DAY, now() + 4 * DAY, "aging"))
  const set = spawnSync(process.execPath, ["run", PSTACK, "setup"], {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  const output = `${set.stdout}${set.stderr}`
  expect(set.status, output).toBe(1)
  expect(output).toMatch(/^not ready$/mu)
  expect(output).toContain("missing the Codex login: ")
  expect(output).toContain("; next: codex login, then pstack setup --logins claude,codex")

  const codexOf = () => {
    const ran = vm(["health", "--json"])
    const report = JSON.parse(ran.output.trim().split("\n").at(-1) ?? "{}") as {
      setup?: readonly { item: string; ok: boolean; next: string | null }[]
    }
    return {
      status: ran.status,
      item: report.setup?.find(({ item }) => item === "the Codex login"),
    }
  }
  const calls = recorded()
  expect(codexOf()).toMatchObject({
    status: 1,
    item: { ok: false, next: "codex login, then pstack setup --logins claude,codex" },
  })
  expect(recorded()).toEqual(calls)

  userLogin(chatgptLogin(now() - 60, now() + 10 * DAY, "fresh"))
  expect(codexOf().item?.ok).toBe(true)
}, 60_000)
