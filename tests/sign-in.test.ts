import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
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
import { type StandInHub, startHub } from "./hub"
import { CHECKOUT, PSTACK, writeConfig } from "./vm"

const GATE_EXIT = 69
const SIGN_IN = "the VMs' sign-in"
const PASSED =
  "== build: exit 0, $1.25, 12 turns\nbuilt\n== review-1: exit 0, $0.5, 3 turns\nREVIEW-VERDICT: PASS\n"
const SUDO = String.raw`if [ "$1" = -n ]; then shift; fi
printf '%s\n' "$*" >> "$BOAT_STATE/sudo"
exec "$@"`
const TAILSCALE = String.raw`printf '%s\n' "$*" >> "$BOAT_STATE/tailscale"`

let scratch: string
let root: string
let state: string
let env: Record<string, string>
let hubs: StandInHub[] = []

interface Ran {
  readonly status: number | null
  readonly output: string
}

interface Item {
  readonly item: string
  readonly ok: boolean
  readonly detail: string
  readonly next: string | null
}

interface Served {
  readonly url: string
  readonly folder: string
}

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

function repository(name: string, from?: string): string {
  const clone = join(scratch, name)
  const origin = join(scratch, `${name}.git`)
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], scratch)
  if (from === undefined) {
    mkdirSync(clone)
    git(["init", "--quiet", "--initial-branch=main"], clone)
    writeFileSync(join(clone, "service.txt"), "a service\n")
    writeConfig(clone)
    git(["add", "-A"], clone)
    git(["commit", "--quiet", "-m", "start the service"], clone)
    git(["remote", "add", "origin", origin], clone)
  } else {
    git(["clone", "--quiet", from, clone], scratch)
    git(["remote", "set-url", "origin", origin], clone)
  }
  git(["push", "--quiet", "origin", "main"], clone)
  mkdirSync(join(clone, ".git", "pstack"))
  writeFileSync(join(clone, ".git", "pstack", "limits.json"), JSON.stringify({ poolMax: 0 }))
  return clone
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "sign in ")))
  state = join(scratch, "boat state")
  const home = join(scratch, "home")
  const bin = join(scratch, "fake bin")
  for (const folder of [home, bin, join(state, "vm", "job")]) mkdirSync(folder, { recursive: true })
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  executable(join(bin, "boat"), standInBoat(CHECKOUT))
  executable(join(bin, "sudo"), SUDO)
  executable(join(bin, "tailscale"), TAILSCALE)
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
  root = repository("the service")
  git(["clone", "--quiet", root, join(state, "vm", CHECKOUT)], scratch)
})

afterEach(() => {
  for (const hub of hubs) hub.stop()
  hubs = []
  rmSync(scratch, { recursive: true, force: true })
})

async function hub(name: string, key: string, models: readonly string[]): Promise<Served> {
  const folder = join(scratch, name)
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), key)
  writeFileSync(join(folder, "hub models"), JSON.stringify(models))
  const started = await startHub(folder)
  hubs.push(started)
  return { url: started.url, folder }
}

const seen = (served: Served): readonly string[] => {
  const file = join(served.folder, "hub seen")
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []
}

function writeProfile(name: string, body: unknown): void {
  const folder = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, `${name}.json`), JSON.stringify(body), { mode: 0o600 })
}

function profile(name: string, url: string): void {
  writeProfile(name, { hub: { transport: "tailscale", url, tag: `tag:${name}` } })
}

function nameProfile(clone: string, name: string): void {
  writeFileSync(join(clone, ".git", "pstack", "sign-in.json"), JSON.stringify({ profile: name }))
}

function signIn(clone: string, name: string, url: string): void {
  nameProfile(clone, name)
  profile(name, url)
}

function secret(profileName: string, name: string, value: string): void {
  const ran = spawnSync(
    process.execPath,
    ["run", PSTACK, "secret", "set", name, "--profile", profileName],
    { cwd: root, env, input: value, encoding: "utf8" },
  )
  if (ran.status !== 0) throw new Error(`secret set ${name}: ${ran.stdout}${ran.stderr}`)
}

function vm(cwd: string, args: readonly string[]): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

function signInHealth(name = SIGN_IN): {
  readonly healthy: boolean
  readonly item: Item | undefined
} {
  const ran = vm(root, ["health", "--json"])
  const last = ran.output.trim().split("\n").at(-1) ?? ""
  try {
    const health = JSON.parse(last) as { healthy: boolean; setup: readonly Item[] }
    return { healthy: health.healthy, item: health.setup.find((each) => each.item === name) }
  } catch {
    throw new Error(`health printed no object: ${ran.output}`)
  }
}

function frames(name: string, output: string, exitCode: number): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  writeFileSync(
    join(state, "frames", name),
    `${JSON.stringify({ type: "stdout", data: output })}\n${JSON.stringify({ type: "exit", exitCode })}\n`,
  )
}

const made = (): readonly string[] =>
  (existsSync(join(state, "args")) ? readFileSync(join(state, "args"), "utf8") : "")
    .split("\n")
    .flatMap((call) => /^new .*--name (\S+)/u.exec(call)?.[1] ?? [])

const starts = (clone: string): readonly string[] => {
  const file = join(clone, ".git", "pstack", "jobs.jsonl")
  return (existsSync(file) ? readFileSync(file, "utf8") : "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { readonly event: string; readonly job: string })
    .flatMap((line) => (line.event === "start" ? [line.job] : []))
}

const claudeEnv = (vmName: string): unknown => {
  const file = join(state, vmName, "job", "claude", "settings.json")
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { env?: unknown }).env : {}
}

const beforeAnyVm = (): void =>
  expect([git(["branch", "--list", "card/demo"]), starts(root), made()]).toEqual(["", [], []])

test("a card job whose clone's profile holds no hub-key, or whose clone's receipt of the snapshot holds no tailscale, exits with the gate's code before card/<id> exists, before its start line and before boat new, naming pstack secret set hub-key, or pstack vm snapshot, which health names as the receipt's tools missing too", async () => {
  frames("card-demo", PASSED, 0)
  const key = `made-up-hub-key-${process.pid}-a`
  const served = await hub("hub a", key, ["claude-test"])
  signIn(root, "clone-a", served.url)
  secret("clone-a", "tailscale-auth-key", `made-up-tailscale-auth-key-${process.pid}-a`)
  const keyless = vm(root, ["card", "demo"])
  expect(keyless.status, keyless.output).toBe(GATE_EXIT)
  expect(keyless.output).toContain(`missing ${SIGN_IN}: profile clone-a holds no hub-key`)
  expect(keyless.output).toContain("; next: pstack secret set hub-key")

  secret("clone-a", "hub-key", key)
  const receipt = {
    snapshot: "a-snapshot",
    at: new Date().toISOString(),
    main: git(["rev-parse", "main"]),
    holds: ["git", "claude", "codex", "agy"],
  }
  writeFileSync(join(root, ".git", "pstack", "snapshot.json"), `${JSON.stringify(receipt)}\n`)
  const toolless = vm(root, ["card", "demo"])
  expect(toolless.status, toolless.output).toBe(GATE_EXIT)
  expect(toolless.output).toContain(
    "missing the receipt's tools: a-snapshot's receipt holds no tailscale, which the hub over Tailscale needs; next: pstack vm snapshot",
  )
  expect(signInHealth("the receipt's tools")).toEqual({
    healthy: false,
    item: {
      item: "the receipt's tools",
      ok: false,
      detail: "a-snapshot's receipt holds no tailscale, which the hub over Tailscale needs",
      next: "pstack vm snapshot",
    },
  })
  beforeAnyVm()
}, 60_000)

test("a card job whose clone's profile of login copies holds no claude-token exits with the gate's code before card/<id> exists, before its start line and before boat new, naming pstack setup and pstack secret set claude-token in the words of health's VMs' sign-in item, which is not ok; with the token stored the item is ok, naming the login copies for claude and the profile", () => {
  frames("card-demo", PASSED, 0)
  nameProfile(root, "clone-a")
  writeProfile("clone-a", { logins: ["claude"] })
  const refused = vm(root, ["card", "demo"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  beforeAnyVm()
  const { healthy, item } = signInHealth()
  expect([healthy, item?.ok, item?.detail]).toEqual([
    false,
    false,
    "profile clone-a holds no claude-token",
  ])
  expect(refused.output).toContain(`missing ${SIGN_IN}: ${item?.detail}; next: ${item?.next}`)
  for (const named of ["pstack setup", "pstack secret set claude-token"]) {
    expect(item?.next).toContain(named)
  }

  secret("clone-a", "claude-token", `made-up-claude-token-${process.pid}`)
  expect(signInHealth().item).toEqual({
    item: SIGN_IN,
    ok: true,
    detail: "login copies for claude, profile clone-a",
    next: null,
  })
}, 60_000)

test("a card job whose hub answers its hub-key 200 listing no model, no claude- model or, for a codex/gpt-test builder, no gpt-test, or answers it 401, exits with the gate's code before card/<id> exists, before its start line and before boat new, naming what is missing; health is not healthy, its VMs' sign-in item's detail the job's own words for Claude; a vm job --sign-in codex whose hub lists no model exits with the gate's code too", async () => {
  frames("card-demo", PASSED, 0)
  const key = `made-up-hub-key-${process.pid}-a`
  const served = await hub("hub a", key, [])
  signIn(root, "clone-a", served.url)
  secret("clone-a", "hub-key", key)
  secret("clone-a", "tailscale-auth-key", `made-up-tailscale-auth-key-${process.pid}-a`)
  const refused = (models: readonly string[], ...more: readonly string[]): string => {
    writeFileSync(join(served.folder, "hub models"), JSON.stringify(models))
    const ran = vm(root, ["card", "demo", ...more])
    expect(ran.status, ran.output).toBe(GATE_EXIT)
    return ran.output
  }
  const sameWords = (output: string): void => {
    const { healthy, item } = signInHealth()
    expect([healthy, item?.ok]).toEqual([false, false])
    expect(output).toContain(`missing ${SIGN_IN}: ${item?.detail}; next: `)
  }

  for (const models of [[], ["gpt-test"]]) {
    const output = refused(models)
    expect(output).toContain(`${served.url} lists no claude- model for claude`)
    sameWords(output)
  }
  writeFileSync(join(served.folder, "hub models"), "[]")
  const codex = vm(root, ["job", "land-gate-x", "main", "--sign-in", "codex", "--", "true"])
  expect(codex.status, codex.output).toBe(GATE_EXIT)
  expect(codex.output).toContain(`${served.url} lists no model for codex`)
  const builder = refused(["claude-test"], "--builder", "codex/gpt-test")
  expect(builder).toContain(`${served.url} lists no gpt-test for codex/gpt-test`)

  writeFileSync(join(served.folder, "hub key"), `made-up-hub-key-${process.pid}-other`)
  const unknown = refused(["claude-test"])
  for (const named of [
    served.url,
    "hub-key",
    "(401)",
    "; next: pstack secret set hub-key --replace",
  ]) {
    expect(unknown).toContain(named)
  }
  sameWords(unknown)
  beforeAnyVm()
}, 60_000)

test("with its profile's hub down, a card job kept with its work run again brings card/<id> home and ends 0, and a --sign-in job attached again after a lost connection ends 0 with the hub-key it prints in no log here; a new card job exits with the gate's code before card/<id> exists, before its start line and before boat new", async () => {
  frames("card-demo", PASSED, 0)
  const key = `made-up-hub-key-${process.pid}-a`
  const served = await hub("hub a", key, ["claude-test"])
  signIn(root, "clone-a", served.url)
  secret("clone-a", "hub-key", key)
  secret("clone-a", "tailscale-auth-key", `made-up-tailscale-auth-key-${process.pid}-a`)
  mkdirSync(join(state, "lose-out"), { recursive: true })
  writeFileSync(join(state, "lose-out", "card-demo"), "")
  const lost = vm(root, ["card", "demo"])
  expect(lost.status, lost.output).toBe(1)
  writeFileSync(join(state, "frames", "land-gate-l"), "")
  const cut = vm(root, ["job", "land-gate-l", "main", "--sign-in", "claude", "--", "true"])
  expect(cut.status, cut.output).toBe(1)
  const built = join(state, "card-demo", CHECKOUT)
  git(["commit", "--quiet", "--allow-empty", "-m", "built on the VM"], built)
  for (const each of hubs) each.stop()

  rmSync(join(state, "lose-out", "card-demo"))
  const home = vm(root, ["card", "demo"])
  expect(home.status, home.output).toBe(0)
  expect(git(["rev-parse", "card/demo"])).toBe(git(["rev-parse", "HEAD"], built))
  frames("land-gate-l", `signed in as ${key}\n`, 0)
  const attached = vm(root, ["job", "land-gate-l", "main", "--sign-in", "claude", "--", "true"])
  expect(attached.status, attached.output).toBe(0)
  const log = readFileSync(join(root, ".git", "pstack", "logs", "vm", "land-gate-l.log"), "utf8")
  expect(log).toContain("signed in as ***")

  const fresh = vm(root, ["card", "other"])
  expect(fresh.status, fresh.output).toBe(GATE_EXIT)
  expect(fresh.output).toContain(`missing ${SIGN_IN}: no answer from ${served.url}`)
  expect([git(["branch", "--list", "card/other"]), starts(root), made()]).toEqual([
    "",
    ["card-demo", "land-gate-l", "card-demo", "land-gate-l"],
    ["card-demo", "land-gate-l"],
  ])
}, 60_000)

test("two clones signed in to profiles of their own each send only their own hub-key, to their own profile's hub, each --sign-in job, claude named or by default, ending 0 with its VM's Claude settings naming that hub and key and no Codex config; a profile whose URL holds a password refuses the job with the gate's code before its start line and boat new, the password in no output", async () => {
  const signedIn = async (clone: string, name: string) => {
    const key = `made-up-hub-key-${process.pid}-${name}`
    const served = await hub(`hub ${name}`, key, ["claude-test"])
    signIn(clone, `clone-${name}`, served.url)
    secret(`clone-${name}`, "hub-key", key)
    secret(
      `clone-${name}`,
      "tailscale-auth-key",
      `made-up-tailscale-auth-key-${process.pid}-${name}`,
    )
    frames(`land-gate-${name}`, "ran\n", 0)
    return { clone, job: `land-gate-${name}`, key, served }
  }
  const a = await signedIn(root, "a")
  const b = await signedIn(repository("the other service", root), "b")
  for (const [each, flags] of [
    [a, ["--sign-in", "claude"]],
    [b, ["--sign-in"]],
  ] as const) {
    const ran = vm(each.clone, ["job", each.job, "main", ...flags, "--", "true"])
    expect(ran.status, ran.output).toBe(0)
  }
  for (const each of [a, b]) {
    expect(new Set(seen(each.served))).toEqual(new Set([`Bearer ${each.key}`]))
    expect(claudeEnv(each.job)).toMatchObject({
      ANTHROPIC_BASE_URL: each.served.url,
      ANTHROPIC_AUTH_TOKEN: each.key,
    })
    expect(existsSync(join(state, each.job, "job", "codex"))).toBe(false)
  }
  expect(made()).toEqual([a.job, b.job])

  const password = `made-up-password-${process.pid}`
  profile("clone-a", a.served.url.replace("://", `://:${password}@`))
  const asked = seen(a.served).length
  const refused = vm(root, ["job", "land-gate-c", "main", "--sign-in", "claude", "--", "true"])
  expect(refused.status, refused.output).toBe(GATE_EXIT)
  expect(refused.output).not.toContain(password)
  expect([made(), starts(root), seen(a.served).length]).toEqual([[a.job, b.job], [a.job], asked])
}, 60_000)

test("a vm job --sign-in claude,codex,agy gets each host's file naming its profile's hub and hub-key, a hub-key its command prints reaches no log here, and a hub that redirects refuses the job with the gate's code before boat new, the hub it names asked nothing", async () => {
  const key = `made-up-hub-key-${process.pid}-a`
  const served = await hub("hub a", key, ["claude-test"])
  signIn(root, "clone-a", served.url)
  secret("clone-a", "hub-key", key)
  secret("clone-a", "tailscale-auth-key", `made-up-tailscale-auth-key-${process.pid}-a`)
  const printing = String.raw`sed -E 's/.*"ANTHROPIC_AUTH_TOKEN":"([^"]*)".*/\1/' "$HOME/job/claude/settings.json"`
  const job = ["job", "land-gate-p", "main", "--sign-in", "claude,codex,agy"]
  const ran = vm(root, [...job, "--", "sh", "-c", printing])
  expect(ran.status, ran.output).toBe(0)
  const onVm = (...path: readonly string[]) =>
    readFileSync(join(state, "land-gate-p", ...path), "utf8")
  expect(onVm(".ascii", "processes", "42.log")).toContain(key)
  const log = readFileSync(join(root, ".git", "pstack", "logs", "vm", "land-gate-p.log"), "utf8")
  expect(log).not.toContain(key)
  expect(log).toContain("***")
  expect(claudeEnv("land-gate-p")).toMatchObject({
    ANTHROPIC_BASE_URL: served.url,
    ANTHROPIC_AUTH_TOKEN: key,
  })
  expect(onVm("job", "codex", "config.toml")).toContain(`base_url = "${served.url}/v1"\n`)
  expect(onVm("job", "codex", "config.toml")).toContain(`experimental_bearer_token = "${key}"\n`)
  expect(JSON.parse(onVm("job", "agy", "settings.json")).env).toMatchObject({
    AGY_LLM_GATEWAY_URL: served.url,
    AGY_LLM_GATEWAY_API_KEY: key,
  })

  const other = await hub("hub b", key, ["claude-test"])
  writeFileSync(join(served.folder, "hub redirects"), `${other.url}/v1/models`)
  const redirected = vm(root, ["job", "land-gate-r", "main", "--sign-in", "claude", "--", "true"])
  expect(redirected.status, redirected.output).toBe(GATE_EXIT)
  expect([seen(other), made()]).toEqual([[], ["land-gate-p"]])
}, 60_000)
