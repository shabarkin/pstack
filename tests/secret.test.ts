import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { inTerminal } from "./terminal"

const SRC = resolve(import.meta.dir, "..", "src")
const PSTACK = join(SRC, "pstack.ts")
const VALUE = "made-up-hub-key-7f3a9c"
const SIGN_IN = ["hub-key", "tailscale-auth-key", "claude-token", "agy-login"]

const FAKE = String.raw`
const fs = require("node:fs")
const path = require("node:path")
const [tool, ...args] = process.argv.slice(2)
const reads = args[0] === "-i" || (tool === "secret-tool" && args[0] === "store")
const stdin = reads ? fs.readFileSync(0, "utf8") : ""
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ tool, args }) + "\n")
const item = (service, account) =>
  path.join(process.env.FAKE_ITEMS, encodeURIComponent(tool + " " + service + " " + account))
if (tool === "security") {
  if (process.env.FAKE_LOCKED) {
    console.error("security: SecKeychainItemCreateFromContent (<default>): User interaction is not allowed.")
    process.exit(36)
  }
  const one = (argv) => {
    const at = (flag) => argv[argv.indexOf(flag) + 1]
    const file = item(at("-s"), at("-a"))
    if (argv[0] === "add-generic-password" && argv.includes("-U")) {
      fs.writeFileSync(file, Buffer.from(at("-X"), "hex"))
      return 0
    }
    if (!fs.existsSync(file)) {
      console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.")
      return 44
    }
    if (argv[0] === "find-generic-password" && argv.includes("-w")) {
      process.stdout.write(fs.readFileSync(file, "utf8") + "\n")
      return 0
    }
    if (argv[0] === "find-generic-password") {
      console.log('keychain: "login.keychain-db"\nclass: "genp"')
      return 0
    }
    if (argv[0] === "delete-generic-password") {
      fs.rmSync(file)
      return 0
    }
    return 2
  }
  const lines = args[0] === "-i" ? stdin.split("\n").filter((line) => line.trim() !== "") : []
  process.exit(args[0] === "-i" ? lines.reduce((_, line) => one(line.trim().split(/\s+/)), 0) : one(args))
}
const attribute = (name) => args[args.indexOf(name) + 1]
const file = item(attribute("service"), attribute("account"))
if (args[0] === "store") fs.writeFileSync(file, stdin)
else if (args[0] === "clear") fs.rmSync(file, { force: true })
else if (args[0] === "lookup" && fs.existsSync(file)) process.stdout.write(fs.readFileSync(file))
else process.exit(1)
`

let scratch: string
let items: string
let calls: string
let env: Record<string, string>

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pstack secret ")))
  items = join(scratch, "items")
  calls = join(scratch, "calls.jsonl")
  const bin = join(scratch, "fake bin")
  for (const folder of [items, bin, join(scratch, "home")]) mkdirSync(folder)
  writeFileSync(join(scratch, "fake.js"), FAKE)
  for (const tool of ["security", "secret-tool"]) {
    const run = `exec "${process.execPath}" "${join(scratch, "fake.js")}" ${tool} "$@"`
    writeFileSync(join(bin, tool), `#!/bin/sh\n${run}\n`, { mode: 0o755 })
  }
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:GIT|PSTACK|XDG|DBUS)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: join(scratch, "home"),
    XDG_CONFIG_HOME: join(scratch, "config"),
    CODEX_HOME: join(scratch, "home", ".codex"),
    PSTACK_SECRET_STORE: "file",
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    FAKE_ITEMS: items,
    FAKE_CALLS: calls,
  }
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function clone(...path: string[]): string {
  const root = join(scratch, ...path)
  mkdirSync(root, { recursive: true })
  const ran = spawnSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: root, env })
  if (ran.status !== 0) throw new Error(`git init: ${ran.stderr}`)
  return root
}

interface Ran {
  readonly status: number | null
  readonly output: string
}

function secret(
  cwd: string,
  args: readonly string[],
  input = "",
  extra: Record<string, string> = {},
): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "secret", ...args], {
    cwd,
    env: { ...env, ...extra },
    input,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

interface Listed {
  readonly store: string
  readonly why: string
  readonly profile: string
  readonly secrets: readonly { readonly name: string; readonly stored: boolean }[]
}

function list(cwd: string, args: readonly string[] = [], extra: Record<string, string> = {}) {
  const ran = secret(cwd, ["list", "--json", ...args], "", extra)
  if (ran.status !== 0) throw new Error(`pstack secret list: ${ran.output}`)
  return JSON.parse(ran.output) as Listed
}

const stored = (listed: Listed): readonly string[] =>
  listed.secrets.filter((held) => held.stored).map((held) => held.name)

function readSecret(profile: string, name: string, extra: Record<string, string> = {}): string {
  const body = [
    `import { readSecret } from ${JSON.stringify(join(SRC, "secrets.ts"))}`,
    `process.stdout.write(await readSecret(${JSON.stringify(profile)}, ${JSON.stringify(name)}))`,
  ].join("\n")
  const ran = spawnSync(process.execPath, ["-e", body], {
    cwd: scratch,
    env: { ...env, ...extra },
    encoding: "utf8",
  })
  if (ran.status !== 0) throw new Error(`readSecret: ${ran.stdout}${ran.stderr}`)
  return ran.stdout
}

const modeOf = (path: string): number => statSync(path).mode & 0o777

const recorded = (): readonly { readonly tool: string; readonly args: readonly string[] }[] =>
  existsSync(calls)
    ? readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : []

const filesHolding = (folder: string, text: string): readonly string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text))

test("set keeps a secret from stdin in the clone's own profile of the file store, as a 0600 file under 0700 folders, and list names it stored", () => {
  const root = clone("a Service")
  const common = join(root, ".git")
  const profile = `a-service-${createHash("sha256").update(common).digest("hex").slice(0, 6)}`

  expect(secret(root, ["set", "hub-key"], `${VALUE}\n`).status).toBe(0)

  const listed = list(root)
  expect(listed).toMatchObject({ store: "file", profile })
  expect(listed.secrets.map((held) => held.name)).toEqual(SIGN_IN)
  expect(stored(listed)).toEqual(["hub-key"])
  expect(readSecret(profile, "hub-key")).toBe(VALUE)
  const folder = join(scratch, "config", "pstack")
  const file = join(folder, "secrets", profile, "hub-key")
  expect(readFileSync(file, "utf8")).toBe(VALUE)
  expect(modeOf(file)).toBe(0o600)
  for (const path of [folder, join(folder, "secrets"), join(folder, "secrets", profile)]) {
    expect(modeOf(path)).toBe(0o700)
  }
  expect(readdirSync(join(folder, "secrets", profile))).toEqual(["hub-key"])
  expect(filesHolding(root, VALUE)).toEqual([])

  expect(secret(root, ["rm", "hub-key"]).status).toBe(0)
  expect(existsSync(file)).toBe(false)
  expect(stored(list(root))).toEqual([])
})

test("two clones keep two hub keys, --profile shares one between them, a profile sign-in.json names is the clone's, and a different value replaces the stored one only with --replace", () => {
  const one = clone("one", "app")
  const two = clone("two", "app")
  expect(secret(one, ["set", "hub-key"], "made-up-key-of-one\n").status).toBe(0)
  expect(secret(two, ["set", "hub-key"], "made-up-key-of-two\n").status).toBe(0)
  const [first, second] = [list(one).profile, list(two).profile]
  expect(first).not.toBe(second)
  expect(readSecret(first, "hub-key")).toBe("made-up-key-of-one")
  expect(readSecret(second, "hub-key")).toBe("made-up-key-of-two")

  expect(secret(one, ["set", "hub-key", "--profile", "shared"], "made-up-shared\n").status).toBe(0)
  expect(stored(list(two, ["--profile", "shared"]))).toEqual(["hub-key"])
  const refused = secret(two, ["set", "hub-key", "--profile", "shared"], "made-up-other\n")
  expect(refused.status).not.toBe(0)
  expect(refused.output).toContain("--replace")
  expect(refused.output).not.toContain("made-up")
  expect(readSecret("shared", "hub-key")).toBe("made-up-shared")
  expect(secret(two, ["set", "hub-key", "--profile", "shared"], "made-up-shared").status).toBe(0)
  const rotated = secret(two, ["set", "hub-key", "--profile", "shared", "--replace"], "made-up-new")
  expect(rotated.status).toBe(0)
  expect(readSecret("shared", "hub-key")).toBe("made-up-new")
  expect(readSecret(first, "hub-key")).toBe("made-up-key-of-one")

  mkdirSync(join(one, ".git", "pstack"), { recursive: true })
  writeFileSync(join(one, ".git", "pstack", "sign-in.json"), '{ "profile": "named" }')
  expect(list(one).profile).toBe("named")
})

test("the Keychain and secret-tool keep a value set on stdin with no argv holding it, presence reads no value from the Keychain, rm removes it, and a locked Keychain fails naming security unlock-keychain", () => {
  const root = clone("app")
  const keychain = { PSTACK_SECRET_STORE: "keychain" }
  const profile = list(root, [], keychain).profile
  const hex = Buffer.from(VALUE).toString("hex")

  expect(secret(root, ["set", "hub-key"], `${VALUE}\r\n`, keychain).status).toBe(0)
  const item = join(items, encodeURIComponent(`security pstack ${profile}/hub-key`))
  expect(readFileSync(item, "utf8")).toBe(VALUE)
  expect(readSecret(profile, "hub-key", keychain)).toBe(VALUE)
  expect(recorded().some((call) => call.args[0] === "-i")).toBe(true)

  const before = recorded().length
  expect(stored(list(root, [], keychain))).toEqual(["hub-key"])
  const presence = recorded().slice(before)
  expect(presence.map((call) => call.args[0])).toEqual(SIGN_IN.map(() => "find-generic-password"))
  expect(presence.filter((call) => call.args.includes("-w"))).toEqual([])

  expect(secret(root, ["rm", "hub-key"], "", keychain).status).toBe(0)
  expect(existsSync(item)).toBe(false)

  const locked = secret(root, ["set", "claude-token"], `${VALUE}\n`, {
    ...keychain,
    FAKE_LOCKED: "1",
  })
  expect(locked.status).not.toBe(0)
  expect(locked.output).toContain("security unlock-keychain")
  expect(locked.output).not.toContain(VALUE)

  const secretTool = { PSTACK_SECRET_STORE: "secret-tool" }
  expect(secret(root, ["set", "hub-key"], `${VALUE}\n`, secretTool).status).toBe(0)
  const kept = join(items, encodeURIComponent(`secret-tool pstack ${profile}/hub-key`))
  expect(readFileSync(kept, "utf8")).toBe(VALUE)
  expect(readSecret(profile, "hub-key", secretTool)).toBe(VALUE)
  expect(stored(list(root, [], secretTool))).toEqual(["hub-key"])
  expect(secret(root, ["rm", "hub-key"], "", secretTool).status).toBe(0)
  expect(existsSync(kept)).toBe(false)

  const argv = recorded().flatMap((call) => call.args)
  expect(argv.filter((arg) => arg.includes(VALUE) || arg.includes(hex))).toEqual([])
  expect(recorded().some((call) => call.tool === "secret-tool" && call.args[0] === "store")).toBe(
    true,
  )
})

test.skipIf(process.platform === "darwin")(
  "off macOS the store is secret-tool when a Secret Service answers on the session bus, and the file store with list saying why when there is no session bus",
  () => {
    const root = clone("app")
    const chosen = { PSTACK_SECRET_STORE: "" }
    const alone = list(root, [], chosen)
    expect(alone.store).toBe("file")
    expect(alone.why).toContain("DBUS_SESSION_BUS_ADDRESS")
    const bus = { ...chosen, DBUS_SESSION_BUS_ADDRESS: "unix:path=/made-up/bus" }
    expect(list(root, [], bus).store).toBe("secret-tool")
  },
)

test("set refuses an empty value, a control byte or a character past ASCII, a name outside the rule and a file-store secret or folder others can read, naming why and printing no value", () => {
  const root = clone("app")
  const profile = list(root).profile
  const refusals: readonly (readonly [readonly string[], string, string])[] = [
    [["set", "hub-key"], "", "empty"],
    [["set", "hub-key"], "made-up\u0007bell\n", "control"],
    [["set", "hub-key"], "made-up\rreturn", "control"],
    [["set", "hub-key"], "made-up-été", "ASCII"],
    [["set", "Hub_Key"], `${VALUE}\n`, "[a-z]"],
    [["set", "../hub-key"], `${VALUE}\n`, "[a-z]"],
  ]
  for (const [args, input, why] of refusals) {
    const ran = secret(root, args, input)
    expect(ran.status).not.toBe(0)
    expect(ran.output).toContain(why)
    expect(ran.output).not.toContain("made-up")
  }
  expect(existsSync(join(scratch, "config", "pstack", "secrets"))).toBe(false)

  expect(secret(root, ["set", "hub-key"], VALUE).status).toBe(0)
  const folder = join(scratch, "config", "pstack", "secrets", profile)
  const file = join(folder, "hub-key")
  for (const [path, mode, fix] of [
    [file, 0o644, "chmod 600"],
    [folder, 0o755, "chmod 700"],
  ] as const) {
    chmodSync(path, mode)
    const ran = secret(root, ["set", "hub-key"], VALUE)
    expect(ran.status).not.toBe(0)
    expect(ran.output).toContain(`${fix} '${path}'`)
    expect(ran.output).not.toContain(VALUE)
    chmodSync(path, mode === 0o644 ? 0o600 : 0o700)
  }
  expect(readSecret(profile, "hub-key")).toBe(VALUE)
})

test("set asks at a hidden prompt in a terminal and stores what was typed, Ctrl-U clearing the line and an empty answer asked again naming why, and Ctrl-C at the prompt stores nothing", async () => {
  const root = clone("app")
  const profile = list(root).profile
  const set = (name: string) => [process.execPath, "run", PSTACK, "secret", "set", name]
  const terminal = inTerminal(set("claude-token"), { cwd: root, env })
  await terminal.shows(`claude-token of profile ${profile}: `)
  terminal.type("\r")
  await terminal.shows("an empty value")
  await terminal.shows(`claude-token of profile ${profile}: `, 2)
  terminal.type("made-up-wrong\x15made-up-claude-token\r")
  expect(await terminal.exited).toBe(0)
  const interrupted = terminal.next(set("hub-key"))
  await terminal.shows(`hub-key of profile ${profile}: `)
  terminal.type("made-up-half")
  terminal.type("\x03")
  expect(await interrupted).toBe(130)
  terminal.close()
  expect(readSecret(profile, "claude-token")).toBe("made-up-claude-token")
  expect(stored(list(root))).toEqual(["claude-token"])
  expect(terminal.output()).not.toContain("made-up")
}, 30_000)

test("a paste holding a line end into the hidden prompt of set --replace is refused naming the rule and asked again, and three refused answers exit 1 keeping the stored value", async () => {
  const root = clone("app")
  const profile = list(root).profile
  expect(secret(root, ["set", "claude-token"], `${VALUE}\n`).status).toBe(0)
  const replace = [process.execPath, "run", PSTACK, "secret", "set", "claude-token", "--replace"]
  const terminal = inTerminal(replace, { cwd: root, env })
  for (const times of [1, 2, 3]) {
    await terminal.shows(`claude-token of profile ${profile}: `, times)
    terminal.type("made-up-head\rmade-up-tail\r")
  }
  expect(await terminal.exited).toBe(1)
  terminal.close()
  expect(readSecret(profile, "claude-token")).toBe(VALUE)
  expect(terminal.output()).toContain("one line of printable ASCII")
  expect(terminal.output()).toContain("give the value on stdin")
  expect(terminal.output()).not.toContain("made-up")
}, 30_000)
