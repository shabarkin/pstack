import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parse } from "yaml"

import { standInBoat } from "./boat"
import { inTerminal } from "./terminal"
import { CHECKOUT, PSTACK, writeConfig } from "./vm"

const STAND_IN = resolve(import.meta.dir, "hub.ts")
const AUTH_KEY = `made-up-auth-key-${process.pid}`
const OTHER_KEY = `made-up-other-key-${process.pid}`
const ANOTHER_HUB_KEY = `made-up-another-hub-key-${process.pid}`
const TAG_NOTE =
  "The tag must be listed under tagOwners in your tailnet's policy file, and the key made for it: reusable and ephemeral."
const AUTH_PROMPT =
  "A reusable auth key for tag:pstack, from your tailnet's keys page (input hidden): "
const CODEX_LOGIN = "The hub has no Codex sign-in, which codex builders need. Sign it in now ("
const AGY_LOGIN = "The hub has no agy models, which agy builders need. Sign it in now ("
const SHIPPED = `# CLIProxyAPI's settings
config-version: 8
server:
  # the address the hub binds; empty binds every interface
  host: ""
  port: 8317
access:
  # the keys a client presents
  api-keys:
    - your-api-key-1
auth-dir: ~/.cli-proxy-api
`
// why: what the fake bin's scripts and pstack need from the system, with no tailscale or systemctl among them.
const TOOLS = [
  "sh",
  "bash",
  "env",
  "cat",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "chmod",
  "ls",
  "sort",
  "sed",
  "grep",
  "tr",
  "head",
  "tail",
  "ps",
  "kill",
  "sleep",
  "nohup",
  "printf",
  "echo",
  "git",
  "jq",
]

let scratch: string
let root: string
let state: string
let bin: string
let hubFolder: string
let brewed: string
let config: string
let port: number
let env: Record<string, string>

interface Ran {
  readonly status: number | null
  readonly output: string
}

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function executable(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const free = server.port ?? 0
  server.stop(true)
  return free
}

const calls = (): readonly string[] =>
  existsSync(join(state, "calls"))
    ? readFileSync(join(state, "calls"), "utf8").trimEnd().split("\n")
    : []

const tailscaleApp = (): string => join(scratch, "Tailscale.app", "Contents", "MacOS", "Tailscale")

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "setup hub ")))
  root = join(scratch, "the service")
  state = join(scratch, "boat state")
  bin = join(scratch, "fake bin")
  hubFolder = join(scratch, "hub")
  brewed = join(scratch, "cliproxyapi")
  config = join(scratch, "homebrew", "etc", "cliproxyapi.conf")
  port = freePort()
  const home = join(scratch, "home")
  const tools = join(scratch, "tools")
  for (const folder of [join(root, ".dev", "todo"), home, tools, hubFolder, state]) {
    mkdirSync(folder, { recursive: true })
  }
  for (const tool of TOOLS) {
    const found = Bun.which(tool)
    if (found !== null) symlinkSync(found, join(tools, tool))
  }
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  writeFileSync(join(hubFolder, "hub models"), JSON.stringify(["claude-test"]))
  writeFileSync(join(scratch, "cliproxyapi.conf.default"), SHIPPED)
  const record = (name: string) => `printf '${name} %s\\n' "$*" >> ${quote(join(state, "calls"))}`
  const log = quote(join(state, "hub log"))
  executable(
    brewed,
    `#!/bin/sh
${record("cliproxyapi")}
case "$1" in
  -h)
    echo "CLIProxyAPI Version: 8.1.17"
    printf 'Usage of cliproxyapi:\\n  -claude-login\\n    \\tLogin to Claude using OAuth\\n  -config string\\n    \\tConfigure File Path (default %s)\\n' ${quote(config)} >&2 ;;
  -config) exec ${quote(process.execPath)} ${quote(STAND_IN)} ${quote(hubFolder)} "$2" ;;
  -*-login) echo "login $1" >> ${quote(join(hubFolder, "hub seen"))} ; exit 1 ;;
esac
`,
  )
  executable(join(bin, "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT, [], "unsaved")}\n`)
  executable(join(bin, "uname"), "#!/bin/sh\necho Darwin\n")
  executable(
    join(bin, "brew"),
    `#!/bin/sh
${record("brew")}
case "$*" in
  "install cliproxyapi")
    cp ${quote(brewed)} ${quote(join(bin, "cliproxyapi"))}
    mkdir -p ${quote(dirname(config))} && cp ${quote(join(scratch, "cliproxyapi.conf.default"))} ${quote(dirname(config))} ;;
  "services start cliproxyapi") nohup ${quote(join(bin, "cliproxyapi"))} -config ${quote(config)} >> ${log} 2>&1 < /dev/null & ;;
esac
`,
  )
  executable(
    join(bin, "systemctl"),
    `#!/bin/sh
${record("systemctl")}
case "$*" in
  "--user enable --now cliproxyapi")
    eval "set -- $(sed -n 's/^ExecStart=//p' "$XDG_CONFIG_HOME/systemd/user/cliproxyapi.service")"
    cd "$HOME" && nohup "$@" >> ${log} 2>&1 < /dev/null & ;;
  "--user restart cliproxyapi") echo "systemctl $*" >> ${quote(join(hubFolder, "hub seen"))} ; exit 1 ;;
esac
`,
  )
  executable(
    tailscaleApp(),
    `#!/bin/sh
${record("tailscale")}
case "$1 $2" in
  "status --json") cat ${quote(join(state, "tailscale status"))} ;;
  "serve status") cat ${quote(join(state, "tailscale serve"))} 2>/dev/null || echo '{}' ;;
  "serve --bg") printf '{"Web":{"localhost:%s":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "\${3#--https=}" "$4" > ${quote(join(state, "tailscale serve"))} ;;
esac
`,
  )
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    PATH: `${bin}:${tools}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    PSTACK_SECRET_STORE: "file",
    PSTACK_TAILSCALE_APP: tailscaleApp(),
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeConfig(root)
  const file = join(root, "pstack.config.ts")
  writeFileSync(file, readFileSync(file, "utf8").replace(/^ {6}hub: \{\n[\s\S]*?^ {6}\},\n/mu, ""))
  writeFileSync(join(root, "service.txt"), "a service\n")
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "a service"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["push", "--quiet", "origin", "main"])
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
})

afterEach(() => {
  const pids = join(hubFolder, "hub pids")
  if (existsSync(pids)) {
    for (const pid of readFileSync(pids, "utf8").trim().split("\n")) {
      try {
        process.kill(Number(pid), "SIGKILL")
      } catch {}
    }
  }
  rmSync(scratch, { recursive: true, force: true })
})

function setup(args: readonly string[]): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "setup", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const installed = (): void => copyFileSync(brewed, join(bin, "cliproxyapi"))

const secrets = (): string => join(env.XDG_CONFIG_HOME ?? "", "pstack", "secrets")

function storedKey(): string {
  const [profile, ...others] = readdirSync(secrets())
  expect(others).toEqual([])
  return readFileSync(join(secrets(), profile ?? "", "hub-key"), "utf8")
}

const status = (key: string): Promise<number> =>
  fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
    .then((response) => response.status)
    .catch(() => 0)

async function serving(path: string): Promise<void> {
  spawn(join(bin, "cliproxyapi"), ["-config", path], {
    env,
    detached: true,
    stdio: "ignore",
  }).unref()
  for (const until = Date.now() + 10_000; (await status("")) === 0; await Bun.sleep(40)) {
    if (Date.now() > until) throw new Error("the stand-in hub never answered")
  }
}

const named = (output: string, item: string): string =>
  output
    .split(/\r?\n/u)
    .find((line) => line.startsWith(`missing ${item}: `))
    ?.slice(`missing ${item}: `.length) ?? ""

const after = (marker: string): readonly string[] => {
  const lines = readFileSync(join(hubFolder, "hub seen"), "utf8").trimEnd().split("\n")
  return lines.slice(lines.indexOf(marker) + 1)
}

const profiles = (): readonly string[] => {
  const folder = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  return existsSync(folder) ? readdirSync(folder) : []
}

const profileHub = (): unknown => {
  const [profile, ...others] = profiles()
  expect(others).toEqual([])
  const file = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles", profile ?? "")
  return JSON.parse(readFileSync(file, "utf8")).hub
}

const inSetup = (...args: readonly string[]) =>
  inTerminal([process.execPath, "run", PSTACK, "setup", ...args], { cwd: root, env })

function unkeyedConfig(): void {
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, `host: 127.0.0.1\nport: ${port}\n`, { mode: 0o600 })
}

test("on a fresh Mac, setup --hub forward --yes installs CLIProxyAPI, writes the config -h names unquoted on stderr only, in a git clone that ignores it, from the cliproxyapi.conf.default beside it with its comments, bound to 127.0.0.1 on --port with mode 600 and none of its keys, starts it with brew services and adds a new stored hub-key under access.api-keys that the hub then takes; a second run changes no byte, stores no key and calls no service", async () => {
  const clone = join(scratch, "homebrew")
  mkdirSync(clone)
  git(["init", "--quiet"], clone)
  writeFileSync(join(clone, ".gitignore"), "/*\n!/.gitignore\n")
  const first = setup(["--hub", "forward", "--yes", "--port", String(port)])
  expect(calls().filter((call) => call.startsWith("brew "))).toEqual([
    "brew install cliproxyapi",
    "brew services start cliproxyapi",
  ])
  expect(statSync(config).mode & 0o777, first.output).toBe(0o600)
  const written = parse(readFileSync(config, "utf8"))
  const key = storedKey()
  expect(key).toMatch(/^[0-9a-f]{64}$/u)
  expect(written).toEqual({
    "config-version": 8,
    server: { host: "127.0.0.1", port },
    access: { "api-keys": [key] },
    "auth-dir": "~/.cli-proxy-api",
  })
  for (const line of SHIPPED.split("\n").filter((each) => each.includes("#"))) {
    expect(readFileSync(config, "utf8")).toContain(line)
  }
  expect(await status(key)).toBe(200)

  const bytes = readFileSync(config, "utf8")
  const before = calls().length
  const second = setup(["--hub", "forward", "--yes", "--port", String(port)])
  expect(readFileSync(config, "utf8"), second.output).toBe(bytes)
  expect(storedKey()).toBe(key)
  expect(
    calls()
      .slice(before)
      .filter((call) => call.startsWith("brew ") || call.startsWith("systemctl ")),
  ).toEqual([])
}, 60_000)

test("on Linux with CLIProxyAPI installed and no config, setup --hub forward without --yes writes nothing and names a config on 127.0.0.1:8317; with --yes and no cliproxyapi.conf.default beside it, it writes the config in config-version 8's layout, a user unit that runs it and starts that unit with systemctl --user enable --now, and the hub takes the stored hub-key", async () => {
  executable(join(bin, "uname"), "#!/bin/sh\necho Linux\n")
  installed()
  const unit = join(env.XDG_CONFIG_HOME ?? "", "systemd", "user", "cliproxyapi.service")
  const asked = setup(["--hub", "forward"])
  expect(asked.output).toContain(
    `missing the hub's config: no config at ${config}; next: write it, listening on 127.0.0.1:8317 only, mode 600, or pstack setup --hub forward --yes\n`,
  )
  expect([existsSync(config), existsSync(unit), existsSync(secrets())]).toEqual([
    false,
    false,
    false,
  ])

  const ran = setup(["--hub", "forward", "--yes", "--port", String(port)])
  expect(readFileSync(unit, "utf8"), ran.output).toContain(
    `ExecStart=${JSON.stringify(join(bin, "cliproxyapi"))} -config ${JSON.stringify(config)}\n`,
  )
  expect(calls().filter((call) => /^(brew|systemctl) /u.test(call))).toEqual([
    "systemctl --user enable --now cliproxyapi",
  ])
  expect(statSync(config).mode & 0o777).toBe(0o600)
  expect(parse(readFileSync(config, "utf8"))).toEqual({
    "config-version": 8,
    server: { host: "127.0.0.1", port },
    access: { "api-keys": [storedKey()] },
  })
  expect(await status(storedKey())).toBe(200)
}, 60_000)

test("adding the hub-key to a config keeps its every comment and key; without --yes and no terminal, or with another --port, nothing changes and the item names the edit; a --hub-config inside a worktree that does not ignore it, open to others or malformed is refused, naming why and printing none of its keys", async () => {
  installed()
  const text = `# the hub's own settings
host: 127.0.0.1 # this machine only
port: ${port}
# keys the VMs present
api-keys:
  - ${OTHER_KEY} # another client's
auth-dir: ~/.cli-proxy-api
`
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, text, { mode: 0o600 })
  await serving(config)

  const asked = setup(["--hub", "forward"])
  expect(readFileSync(config, "utf8")).toBe(text)
  expect(existsSync(secrets())).toBe(false)
  expect(asked.output).toMatch(/^missing the hub's key: profile \S+ holds no hub-key; next: /mu)
  expect(asked.output).toContain(
    `'s hub-key to ${config}'s api-keys, or pstack setup --hub forward --yes\n`,
  )
  setup(["--hub", "forward", "--yes", "--port", String(port + 1)])
  expect(readFileSync(config, "utf8")).toBe(text)
  expect(existsSync(secrets())).toBe(false)

  const added = setup(["--hub", "forward", "--yes"])
  const now = readFileSync(config, "utf8")
  for (const line of text.split("\n").filter((each) => each.includes("#"))) {
    expect(now, added.output).toContain(line)
  }
  const key = storedKey()
  expect(parse(now)).toEqual({
    host: "127.0.0.1",
    port,
    "api-keys": [OTHER_KEY, key],
    "auth-dir": "~/.cli-proxy-api",
  })
  expect(statSync(config).mode & 0o777).toBe(0o600)
  expect(await status(key)).toBe(200)

  const inside = join(root, "hub.yaml")
  writeFileSync(inside, text, { mode: 0o600 })
  const open = join(scratch, "open.yaml")
  writeFileSync(open, text)
  chmodSync(open, 0o644)
  const broken = join(scratch, "broken.yaml")
  writeFileSync(broken, `port: ${port}\napi-keys:\n  - ${OTHER_KEY}\n  bad: [\n`, { mode: 0o600 })
  const scalar = join(scratch, "scalar.yaml")
  writeFileSync(scalar, "null\n", { mode: 0o600 })
  for (const [path, why] of [
    [inside, "worktree"],
    [open, "chmod 600"],
    [broken, "no YAML"],
    [scalar, `missing the hub's config: ${scalar} is no YAML mapping; `],
  ] as const) {
    const before = readFileSync(path, "utf8")
    const refused = setup(["--hub", "forward", "--yes", "--hub-config", path])
    expect(refused.output).toContain(why)
    expect(refused.status, refused.output).toBe(1)
    expect(refused.output).not.toMatch(/^\s+at /mu)
    expect(refused.output).not.toContain(OTHER_KEY)
    expect(readFileSync(path, "utf8")).toBe(before)
  }
}, 60_000)

test("a config-version 8 config takes the hub-key under access.api-keys with --yes, keeping every comment and key, mode 600 and no top-level api-keys, and the profile takes its server.port; a second run without --yes or a terminal finds the key there, edits nothing and ends ready, and so does a run on that config without its config-version line", async () => {
  installed()
  const text = `# the hub's own settings
config-version: 8
server:
  host: 127.0.0.1 # this machine only
  port: ${port}
access:
  # keys the VMs present
  api-keys:
    - ${OTHER_KEY} # another client's
auth-dir: ~/.cli-proxy-api
`
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, text, { mode: 0o600 })
  await serving(config)

  const added = setup(["--hub", "forward", "--yes"])
  const now = readFileSync(config, "utf8")
  for (const line of text.split("\n").filter((each) => each.includes("#"))) {
    expect(now, added.output).toContain(line)
  }
  const key = storedKey()
  expect(parse(now)).toEqual({
    "config-version": 8,
    server: { host: "127.0.0.1", port },
    access: { "api-keys": [OTHER_KEY, key] },
    "auth-dir": "~/.cli-proxy-api",
  })
  expect(statSync(config).mode & 0o777).toBe(0o600)
  expect(await status(key)).toBe(200)
  expect(profileHub()).toEqual({ transport: "forward", port })

  const found = setup(["--hub", "forward"])
  expect(readFileSync(config, "utf8")).toBe(now)
  expect(found.status, found.output).toBe(0)

  const unversioned = now.replace("config-version: 8\n", "")
  writeFileSync(config, unversioned)
  const sections = setup(["--hub", "forward"])
  expect(readFileSync(config, "utf8")).toBe(unversioned)
  expect(sections.status, sections.output).toBe(0)
}, 60_000)

test("a hub listing no claude- model stops the hub's walk, naming cliproxyapi -claude-login -config <the config>, before it serves the hub on the tailnet or writes a profile", () => {
  installed()
  writeFileSync(join(hubFolder, "hub models"), JSON.stringify(["gpt-test"]))
  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "localhost." } }),
  )
  const ran = setup(["--hub", "tailscale", "--yes", "--port", String(port)])
  expect(ran.output).toMatch(/^missing the hub's Claude sign-in: /mu)
  expect(ran.output).toContain(
    `; next: cliproxyapi -claude-login -config ${quote(config)}, then pstack setup --hub tailscale --port ${port} --yes\n`,
  )
  expect(calls().filter((call) => call.startsWith("tailscale serve --bg"))).toEqual([])
  expect(profiles()).toEqual([])
}, 60_000)

test("--hub tailscale --yes, with tailscale only at the macOS app's path: signed out it names the app's tailscale up and serves nothing; signed in it serves the hub's port, writes the profile's URL without the trailing dot and prints the tagOwners line before the auth key's prompt; a second run finds the port served and serves nothing again", async () => {
  installed()
  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "localhost." } }),
  )
  const out = setup(["--hub", "tailscale", "--yes", "--port", String(port)])
  expect(named(out.output, "tailscale sign-in")).toBe(
    `tailscale is NeedsLogin; next: ${quote(tailscaleApp())} up, then pstack setup --hub tailscale --port ${port} --yes`,
  )
  expect(calls().filter((call) => call.startsWith("tailscale serve --bg"))).toEqual([])
  expect(profiles()).toEqual([])

  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "localhost." } }),
  )
  const shell = inTerminal(
    [process.execPath, "run", PSTACK, "setup", "--hub", "tailscale", "--yes", "--port", `${port}`],
    { cwd: root, env },
  )
  await shell.shows(
    `The hub has no Codex sign-in, which codex builders need. Sign it in now (cliproxyapi -codex-login -config ${quote(config)})? [y/N] `,
  )
  shell.type("\r")
  await shell.shows(
    `The hub has no agy models, which agy builders need. Sign it in now (cliproxyapi -antigravity-login -config ${quote(config)})? [y/N] `,
  )
  shell.type("\r")
  await shell.shows(`The hub's address [https://localhost:${port}]: `)
  shell.type("\r")
  await shell.shows("The tag the VMs join your tailnet with [tag:pstack]: ")
  shell.type("\r")
  await shell.shows(AUTH_PROMPT)
  shell.type(`${AUTH_KEY}\r`)
  await shell.exited
  shell.close()
  const shown = shell.output()
  expect(shown.indexOf(TAG_NOTE)).toBeGreaterThan(-1)
  expect(shown.indexOf(TAG_NOTE)).toBeLessThan(shown.indexOf(AUTH_PROMPT))
  expect(calls().filter((call) => call.startsWith("tailscale serve --bg"))).toEqual([
    `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`,
  ])
  const [profile] = profiles()
  const written = JSON.parse(
    readFileSync(join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles", profile ?? ""), "utf8"),
  )
  expect(written.hub).toEqual({
    transport: "tailscale",
    url: `https://localhost:${port}`,
    tag: "tag:pstack",
  })
  expect(calls().filter((call) => /-(claude|codex|antigravity)-login/u.test(call))).toEqual([])

  const again = setup(["--hub", "tailscale", "--yes", "--port", String(port)])
  expect(
    calls().filter((call) => call.startsWith("tailscale serve --bg")),
    again.output,
  ).toHaveLength(1)
}, 60_000)

test("in a terminal, answer 1 with --yes sets the hub up on this machine as --hub forward does: the hub's config gets a new stored hub-key, the hub is started and takes it, and the profile is the forward at the config's port; --reconfigure then offers 1, and Enter keeps the forward", async () => {
  installed()
  unkeyedConfig()
  const first = inSetup("--yes")
  await first.shows("Choose 1, 2 or 3 [1]: ")
  first.type("1\r")
  await first.shows(CODEX_LOGIN)
  first.type("\r")
  await first.shows(AGY_LOGIN)
  first.type("\r")
  await first.exited
  first.close()
  const key = storedKey()
  expect(parse(readFileSync(config, "utf8")), first.output()).toEqual({
    host: "127.0.0.1",
    port,
    "api-keys": [key],
  })
  expect(calls().filter((call) => call.startsWith("brew "))).toEqual([
    "brew services start cliproxyapi",
  ])
  expect(await status(key)).toBe(200)
  expect(profileHub()).toEqual({ transport: "forward", port })

  const kept = inSetup("--reconfigure", "--yes")
  await kept.shows("Choose 1, 2 or 3 [1]: ")
  kept.type("\r")
  await kept.shows(CODEX_LOGIN)
  kept.type("\r")
  await kept.shows(AGY_LOGIN)
  kept.type("\r")
  await kept.exited
  kept.close()
  expect(profileHub(), kept.output()).toEqual({ transport: "forward", port })
}, 60_000)

test("in a terminal, answer 2 then on this machine, with --yes, sets the hub up here as --hub tailscale does: the hub started with a stored hub-key it takes, its port served on the tailnet, and the profile at the hub's tailnet URL; on that profile, where the hub runs offers 1 again", async () => {
  installed()
  unkeyedConfig()
  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "localhost." } }),
  )
  const shell = inSetup("--yes")
  await shell.shows("Choose 1, 2 or 3 [1]: ")
  shell.type("2\r")
  await shell.shows("Where does the hub run?\r\n  1. on this machine\r\n  2. on another machine")
  await shell.shows("Choose 1 or 2 [1]: ")
  shell.type("\r")
  await shell.shows(CODEX_LOGIN)
  shell.type("\r")
  await shell.shows(AGY_LOGIN)
  shell.type("\r")
  await shell.shows(`The hub's address [https://localhost:${port}]: `)
  shell.type("\r")
  await shell.shows("The tag the VMs join your tailnet with [tag:pstack]: ")
  shell.type("\r")
  await shell.shows(AUTH_PROMPT)
  shell.type(`${AUTH_KEY}\r`)
  await shell.exited
  shell.close()
  expect(calls().filter((call) => /^(brew|tailscale serve --bg) /u.test(call))).toEqual([
    "brew services start cliproxyapi",
    `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`,
  ])
  expect(await status(storedKey())).toBe(200)
  expect(profileHub()).toEqual({
    transport: "tailscale",
    url: `https://localhost:${port}`,
    tag: "tag:pstack",
  })

  const again = inSetup("--reconfigure", "--yes")
  await again.shows("Choose 1, 2 or 3 [")
  again.type("\r")
  await again.shows("Choose 1 or 2 [1]: ")
  again.type("2\r")
  await again.shows(`The hub's address [https://localhost:${port}]: `)
  again.type("\r")
  await again.shows("The tag the VMs join your tailnet with [tag:pstack]: ")
  again.type("\r")
  await again.exited
  again.close()
}, 60_000)

test("in a terminal, Enter at the sign-in question, at where the hub runs and at the address keeps a profile's hub over Tailscale at another machine's address, with tailscale here naming this machine and with no tailscale here, and sets no hub up here", async () => {
  installed()
  unkeyedConfig()
  // why: a hub holding every sign-in asks nothing, so a hub set up here would reach the address too.
  writeFileSync(
    join(hubFolder, "hub models"),
    JSON.stringify(["claude-test", "gpt-test", "gemini-test"]),
  )
  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "localhost." } }),
  )
  const elsewhere = { transport: "tailscale", url: "http://127.0.0.1:9", tag: "tag:pstack" }
  const made = inSetup("--hub-url", elsewhere.url, "--tag", elsewhere.tag)
  await made.shows(AUTH_PROMPT)
  made.type(`${AUTH_KEY}\r`)
  await made.shows(`The key the hub at ${elsewhere.url} accepts (input hidden): `)
  made.type(`${ANOTHER_HUB_KEY}\r`)
  await made.exited
  made.close()
  const hubSetup = () => calls().filter((call) => /^(cliproxyapi|brew|systemctl) /u.test(call))

  for (const each of ["tailscale naming this machine", "no tailscale"]) {
    if (each === "no tailscale") rmSync(tailscaleApp())
    const shell = inSetup("--reconfigure", "--yes")
    await shell.shows("Choose 1, 2 or 3 [")
    shell.type("\r")
    await shell.shows("Choose 1 or 2 [")
    shell.type("\r")
    await shell.shows("The hub's address [")
    shell.type("\r")
    await shell.shows("The tag the VMs join your tailnet with [")
    shell.type("\r")
    await shell.exited
    shell.close()
    expect(hubSetup(), each).toEqual([])
    expect(profileHub(), each).toEqual(elsewhere)
  }
}, 60_000)

test("in a terminal, answer 2 then on this machine, with --yes, and another hub's address typed, asks after the auth key for the key that hub accepts and stores it as the hub-key in place of the local hub's", async () => {
  installed()
  unkeyedConfig()
  writeFileSync(
    join(state, "tailscale status"),
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "localhost." } }),
  )
  const shell = inSetup("--yes")
  await shell.shows("Choose 1, 2 or 3 [1]: ")
  shell.type("2\r")
  await shell.shows("Choose 1 or 2 [1]: ")
  shell.type("\r")
  await shell.shows(CODEX_LOGIN)
  shell.type("\r")
  await shell.shows(AGY_LOGIN)
  shell.type("\r")
  await shell.shows(`The hub's address [https://localhost:${port}]: `)
  shell.type("http://127.0.0.1:9\r")
  await shell.shows("The tag the VMs join your tailnet with [tag:pstack]: ")
  shell.type("\r")
  await shell.shows(AUTH_PROMPT)
  shell.type(`${AUTH_KEY}\r`)
  await shell.shows("The key the hub at http://127.0.0.1:9 accepts (input hidden): ")
  shell.type(`${ANOTHER_HUB_KEY}\r`)
  await shell.exited
  shell.close()
  expect(storedKey()).toBe(ANOTHER_HUB_KEY)
}, 60_000)

test("a step whose tool is missing becomes an item naming it and setup still ends with its items: no brew on a Mac without CLIProxyAPI, no systemctl on Linux", () => {
  rmSync(join(bin, "brew"))
  const mac = setup(["--hub", "forward", "--yes", "--port", String(port)])
  expect(named(mac.output, "cliproxyapi")).toBe(
    `no cliproxyapi on PATH, and no brew on PATH; next: install Homebrew (https://brew.sh), or install it from the CLIProxyAPI releases page, then pstack setup --hub forward --port ${port} --yes`,
  )

  executable(join(bin, "uname"), "#!/bin/sh\necho Linux\n")
  installed()
  rmSync(join(bin, "systemctl"))
  const linux = setup(["--hub", "forward", "--yes", "--port", String(port)])
  expect(named(linux.output, "the hub")).toBe(
    `nothing answers at http://127.0.0.1:${port}, and no systemctl on PATH; next: start it yourself with cliproxyapi -config ${quote(config)}, then pstack setup --hub forward --port ${port} --yes`,
  )
  expect(existsSync(config)).toBe(true)
}, 60_000)

test("a hub sign-in that exits nonzero ends the hub's walk at once, naming the command, its code and the setup that takes it on, with no wait on the hub and no profile: the Claude sign-in, then the Codex one", async () => {
  installed()
  const walked = async (models: readonly string[], answer: string, question: string) => {
    writeFileSync(join(hubFolder, "hub models"), JSON.stringify(models))
    const shell = inTerminal(
      [process.execPath, "run", PSTACK, "setup", "--hub", "forward", "--yes", "--port", `${port}`],
      { cwd: root, env },
    )
    await shell.shows(question)
    shell.type(answer)
    await shell.exited
    shell.close()
    return shell.output()
  }
  const login = (flag: string) => `cliproxyapi ${flag} -config ${quote(config)}`

  const claude = await walked(
    ["gemini-test"],
    "\r",
    `Sign it in now (${login("-claude-login")})? [Y/n] `,
  )
  expect(named(claude, "the hub's Claude sign-in")).toBe(
    `${login("-claude-login")} exited 1; next: ${login("-claude-login")}, then pstack setup --hub forward --port ${port} --yes`,
  )
  expect(after("login -claude-login")).toEqual([])

  const codex = await walked(
    ["claude-test", "gemini-test"],
    "y\r",
    `Sign it in now (${login("-codex-login")})? [y/N] `,
  )
  expect(named(codex, "the hub's Codex sign-in")).toBe(
    `${login("-codex-login")} exited 1; next: ${login("-codex-login")}, then pstack setup --hub forward --port ${port} --yes`,
  )
  expect(after("login -codex-login")).toEqual([])
  expect(profiles()).toEqual([])
}, 60_000)

test("on Linux, with a quoted config.yaml as -h's default, setup writes and runs the config in the home folder by its absolute path; a hub refusing the key its config holds is restarted with --yes only through the unit setup wrote, a restart that exits nonzero ends the step with no wait on the hub, and a hub with no unit is not restarted with --yes", async () => {
  executable(join(bin, "uname"), "#!/bin/sh\necho Linux\n")
  executable(
    join(bin, "cliproxyapi"),
    readFileSync(brewed, "utf8").replace(quote(config), quote('"config.yaml"')),
  )
  const home = join(scratch, "home", "config.yaml")
  const unit = join(env.XDG_CONFIG_HOME ?? "", "systemd", "user", "cliproxyapi.service")
  const flags = ["--hub", "forward", "--yes", "--port", String(port)]
  const retry = `pstack setup --hub forward --port ${port} --yes`

  const first = setup(flags)
  expect(readFileSync(unit, "utf8"), first.output).toContain(
    `ExecStart=${JSON.stringify(join(bin, "cliproxyapi"))} -config ${JSON.stringify(home)}\n`,
  )
  expect(parse(readFileSync(home, "utf8")).access["api-keys"]).toEqual([storedKey()])
  expect(await status(storedKey())).toBe(200)
  const [profile] = profiles().map((file) => file.replace(/\.json$/u, ""))
  const refused = `http://127.0.0.1:${port} refused profile ${profile}'s hub-key`

  writeFileSync(join(hubFolder, "hub answers"), "401")
  const restarted = setup(flags)
  expect(named(restarted.output, "the hub's key")).toBe(
    `${refused}, and systemctl --user restart cliproxyapi exited 1; next: restart the hub yourself, then ${retry}`,
  )
  // why: setup's end checks the profile's hub once; a wait on the hub polls it every 250 ms.
  expect(after("systemctl --user restart cliproxyapi")).toEqual([`Bearer ${storedKey()}`])

  rmSync(unit)
  const before = calls().length
  const kept = setup(flags)
  expect(
    calls()
      .slice(before)
      .filter((call) => call.startsWith("systemctl ")),
  ).toEqual([])
  expect(named(kept.output, "the hub's key")).toBe(
    `${refused}; next: restart the hub yourself, then ${retry}`,
  )
}, 60_000)
