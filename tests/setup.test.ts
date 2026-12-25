import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { standInBoat } from "./boat"
import { type StandInHub, startHub } from "./hub"
import { inTerminal } from "./terminal"
import { CHECKOUT, PSTACK, writeConfig } from "./vm"
import { CLAUDE, SUDO } from "./vm-hosts"

const HUB_KEY = `made-up-hub-key-${process.pid}`
const ANOTHER_HUB_KEY = `made-up-another-hub-key-${process.pid}`
const AUTH_KEY = `made-up-auth-key-${process.pid}`
const NEW_AUTH_KEY = `made-up-new-auth-key-${process.pid}`
const STARTS =
  "It starts one default VM for about 10 minutes, within boat's included starts. [Y/n] "
const QUESTION = "How do Claude Code, Codex and agy sign in on the VMs?"
const KEEP = "Keep the VMs' sign-in (the hub over Tailscale, "
const CLAUDE_TOKEN = `made-up-claude-token-${process.pid}`
const ROTATED_TOKEN = `made-up-rotated-claude-token-${process.pid}`
const MAKE_TOKEN = "Make a Claude token now (claude setup-token, which opens your browser)? [Y/n] "
const PASTE_TOKEN = "Paste the token claude setup-token printed (input hidden): "
const WHERE = "Where does the hub run?"
const NO_PROFILE =
  "pstack setup in a terminal, pstack setup --hub forward, pstack setup --hub-url <url> --tag <tag>, or pstack setup --logins claude"
const HOUR_MS = 60 * 60_000

let scratch: string
let root: string
let state: string
let lead: string
let hub: StandInHub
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
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "setup ")))
  root = join(scratch, "the service")
  state = join(scratch, "boat state")
  lead = join(root, ".git", "pstack")
  const home = join(scratch, "home")
  const template = join(state, "vm")
  const bin = join(scratch, "fake bin")
  for (const folder of [join(root, ".dev", "todo"), home, join(template, "job")]) {
    mkdirSync(folder, { recursive: true })
  }
  const identity = "[user]\n  name = test\n  email = test@localhost\n"
  writeFileSync(join(scratch, "gitconfig"), identity)
  writeFileSync(join(template, ".gitconfig"), identity)
  executable(join(template, ".local", "bin", "claude"), CLAUDE)
  symlinkSync(Bun.which("jq") ?? "jq", join(template, ".local", "bin", "jq"))
  executable(join(bin, "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT, [], "unsaved")}\n`)
  executable(join(bin, "sudo"), SUDO)
  executable(join(bin, "tailscale"), '#!/bin/sh\necho "$*" >> "$BOAT_STATE/tailscale"\n')
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    PATH: `${bin}:/usr/bin:/bin`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    PSTACK_SECRET_STORE: "file",
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(
    join(root, ".dev", "todo", "demo.md"),
    "---\ncreated: 2026-01-01\nkind: chore\npriority: low\ntouches: [service.txt]\n---\n\n# A demo card\n",
  )
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeFileSync(
    join(root, "setup.sh"),
    `set -e\ngit clone -q -b main "$HOME/job/repo.bundle" "$HOME/${CHECKOUT}"\n`,
  )
  writeConfig(root)
  const config = join(root, "pstack.config.ts")
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(/^ {6}hub: \{\n[\s\S]*?^ {6}\},\n/mu, ""),
  )
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "a service with one card"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["push", "--quiet", "origin", "main"])
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), HUB_KEY)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test"]))
  hub = await startHub(folder)
})

afterEach(() => {
  hub.stop()
  rmSync(scratch, { recursive: true, force: true })
})

function pstack(args: readonly string[], extra: Record<string, string> = {}, input?: string): Ran {
  const ran = spawnSync(process.execPath, ["run", PSTACK, ...args], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input }),
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const setup = (args: readonly string[] = [], extra: Record<string, string> = {}): Ran =>
  pstack(["setup", ...args], extra)

const hubFlags = (): readonly string[] => [
  "--hub",
  "tailscale",
  "--hub-url",
  hub.url,
  "--tag",
  "tag:test",
]

function secret(name: string, value: string): void {
  const ran = pstack(["secret", "set", name], {}, value)
  if (ran.status !== 0) throw new Error(`secret set ${name}: ${ran.output}`)
}

const inSetup = (...args: readonly string[]) =>
  inTerminal([process.execPath, "run", PSTACK, "setup", ...args], { cwd: root, env })

const files = (folder: string): readonly string[] =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
    : []

const newCalls = (): readonly string[] =>
  existsSync(join(state, "args"))
    ? readFileSync(join(state, "args"), "utf8")
        .split("\n")
        .filter((call) => call.startsWith("new "))
    : []

const made = (): readonly string[] =>
  newCalls().flatMap((call) => /--name (\S+)/u.exec(call)?.[1] ?? [])

const written = (): { readonly profile: string; readonly held: Record<string, unknown> } => {
  const { profile } = JSON.parse(readFileSync(join(lead, "sign-in.json"), "utf8"))
  const file = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles", `${profile}.json`)
  return { profile, held: JSON.parse(readFileSync(file, "utf8")) }
}

const chosen = (): { readonly profile: string; readonly hub: unknown } => {
  const { profile, held } = written()
  return { profile, hub: held.hub }
}

const stored = (profile: string, name: string): string =>
  readFileSync(join(env.XDG_CONFIG_HOME ?? "", "pstack", "secrets", profile, name), "utf8")

test("with no terminal and nothing done on a boat config, setup asks nothing, writes no file, makes no VM, prints each missing item's next step and exits 1, with --yes too; the VMs' sign-in's next step names the three ways to set it up", () => {
  writeFileSync(join(state, "signed-out"), "")
  for (const args of [[], ["--yes"]]) {
    const ran = setup(args)
    expect(ran.status, ran.output).toBe(1)
    expect(ran.output).toContain(
      "missing boat sign-in: signed out (boat status --check, exit 1); next: boat onboard in a terminal, or boat login --key-stdin < <a file holding a boat API token>",
    )
    expect(ran.output).toMatch(
      new RegExp(`^missing the VMs' sign-in: no profile \\S+: .+; next: ${NO_PROFILE}$`, "mu"),
    )
    expect(ran.output).not.toMatch(/\[Y\/n\]|Choose \d/u)
    expect(ran.output).toMatch(/^not ready$/mu)
  }
  expect(files(lead)).toEqual([])
  expect(files(env.XDG_CONFIG_HOME ?? "")).toEqual([])
  expect(git(["status", "--porcelain"])).toBe("")
  expect(newCalls()).toEqual([])
}, 60_000)

test("with no terminal setup takes the hub's transport from its flags: --port alone writes the forward, --hub-url or --tag alone Tailscale, and --hub wins over the other transport's flags", () => {
  setup(["--port", "8318"])
  expect(chosen().hub).toEqual({ transport: "forward", port: 8318 })
  setup(["--hub-url", hub.url])
  expect(chosen().hub).toEqual({ transport: "tailscale", url: hub.url, tag: "tag:pstack" })
  setup(["--tag", "tag:test"])
  expect(chosen().hub).toEqual({ transport: "tailscale", url: hub.url, tag: "tag:test" })
  setup(["--hub", "forward", "--hub-url", hub.url, "--tag", "tag:other"])
  expect(chosen().hub).toEqual({ transport: "forward", port: 8317 })
  setup(["--hub", "tailscale", "--hub-url", hub.url, "--port", "8319"])
  expect(chosen().hub).toEqual({ transport: "tailscale", url: hub.url, tag: "tag:pstack" })
}, 60_000)

test("setup --hub-url with --port and no --hub, which names two hubs, is refused naming both flags and writes no profile", () => {
  const refused = setup(["--hub-url", hub.url, "--port", "8318"])
  expect(refused.status, refused.output).toBe(1)
  expect(refused.output).toMatch(/^FAILED: --hub-url .*--port/mu)
  expect(files(lead)).toEqual([])
  expect(files(env.XDG_CONFIG_HOME ?? "")).toEqual([])
}, 60_000)

test("setup with the hub's flags and --snapshot, the hub's secrets stored by pstack secret set and boat signed in, writes the clone's sign-in, makes one default VM for the snapshot and exits 0; a card job then ends 0 with its commit home, the card in done/ and a PASS note, and a second setup makes no VM", () => {
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  const ran = setup([...hubFlags(), "--snapshot"])
  expect(ran.status, ran.output).toBe(0)
  const { profile, hub: written } = chosen()
  expect(written).toEqual({ transport: "tailscale", url: hub.url, tag: "tag:test" })
  expect(stored(profile, "hub-key")).toBe(HUB_KEY)
  expect(newCalls()).toEqual([
    expect.stringMatching(/ --name a-snapshot-build .* --type default /u),
  ])

  const card = pstack(["vm", "card", "demo"])
  expect(card.status, card.output).toBe(0)
  const tip = git(["rev-parse", "card/demo"])
  expect(git(["rev-list", "--count", `main..${tip}`])).not.toBe("0")
  expect(git(["ls-tree", "-r", "--name-only", tip, ".dev"])).toBe(".dev/done/demo.md")
  expect(git(["notes", "--ref=refs/notes/review", "show", tip])).toMatch(/^PASS /u)

  const again = setup()
  expect(again.status, again.output).toBe(0)
  expect(made()).toEqual(["a-snapshot-build", "card-demo"])
}, 90_000)

test("setup takes no inherited PSTACK_OVER_BUDGET: with boat's next start priced, --snapshot makes no VM, names the price and exits 1; with every item ok, a failed job of yesterday leaves setup at 0 while health exits 1", () => {
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  const over = { PSTACK_OVER_BUDGET: "1" }
  writeFileSync(
    join(state, "limits"),
    JSON.stringify({
      canStart: true,
      nextStartDollars: 0.05,
      packBalanceDollars: 40,
      starts: { day: { used: 3, limit: 840 } },
    }),
  )
  const priced = setup([...hubFlags(), "--snapshot"], over)
  expect(priced.status, priced.output).toBe(1)
  expect(priced.output).toMatch(
    /^refused: starts: .*next start \$0\.05.*; setup starts no paid VM/mu,
  )
  expect(newCalls()).toEqual([])

  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const yesterday = new Date(Date.now() - 23 * HOUR_MS).toISOString()
  appendFileSync(
    join(lead, "jobs.jsonl"),
    `${JSON.stringify({ at: yesterday, event: "end", job: "card-old", card: "old", type: "default", pid: process.pid, exit: 1 })}\n`,
  )
  const health = pstack(["vm", "health", "--json"], over)
  expect(health.status, health.output).toBe(1)
  const report = JSON.parse(health.output.trim().split("\n").at(-1) ?? "{}")
  expect(report.failed.map((job: { readonly job: string }) => job.job)).toEqual(["card-old"])
  expect(report.setup.filter((each: { readonly ok: boolean }) => !each.ok)).toEqual([])

  const ready = setup([], over)
  expect(ready.status, ready.output).toBe(0)
  expect(newCalls()).toEqual([])
}, 60_000)

test("in a terminal, with boat's next start priced, setup asks no snapshot question and makes no VM: its line names the price and that setup starts no paid VM, and it exits 1", async () => {
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  setup(hubFlags())
  const { profile } = chosen()
  writeFileSync(
    join(state, "limits"),
    JSON.stringify({
      canStart: true,
      nextStartDollars: 0.05,
      packBalanceDollars: 40,
      starts: { day: { used: 3, limit: 840 } },
    }),
  )
  const priced = inSetup()
  await priced.shows(`${KEEP}${hub.url}, profile ${profile})? [Y/n] `)
  priced.type("\r")
  await priced.shows("not ready")
  expect(await priced.exited).toBe(1)
  priced.close()
  expect(priced.output()).toMatch(
    /refused: starts: .*next start \$0\.05.*; setup starts no paid VM/u,
  )
  expect(priced.output()).not.toContain("Build the snapshot")
  expect(newCalls()).toEqual([])
}, 60_000)

test("a snapshot listing boat cannot give, with the snapshot ready on boat, builds nothing: setup --snapshot makes no VM, names the listing and exits 1", () => {
  executable(
    join(scratch, "fake bin", "boat"),
    `#!/bin/sh\nif [ "$1" = snapshots ] && [ -f "$BOAT_STATE/snapshots-fails" ]; then echo "boat could not reach its server" >&2; exit 1; fi\n${standInBoat(CHECKOUT, [], "unsaved")}\n`,
  )
  writeFileSync(join(state, "snapshots-fails"), "")
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const ran = setup([...hubFlags(), "--snapshot"])
  expect(ran.status, ran.output).toBe(1)
  expect(newCalls()).toEqual([])
  expect(ran.output).toContain(
    "missing the snapshot: boat snapshots --all, exit 1; next: boat snapshots --all --json",
  )
}, 60_000)

test("with no origin, or no commit on main, setup --snapshot offers no snapshot, makes no VM and names the repository's step", () => {
  git(["remote", "remove", "origin"])
  const originless = setup(["--snapshot"])
  expect(originless.status, originless.output).toBe(1)
  expect(originless.output).toMatch(
    /^missing origin: .+; next: git remote add origin <url>, then git push origin main$/mu,
  )
  expect(newCalls()).toEqual([])

  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["branch", "-m", "main", "trunk"])
  const mainless = setup(["--snapshot"])
  expect(mainless.status, mainless.output).toBe(1)
  expect(mainless.output).toContain("missing main: no commit on main; next: commit to main first")
  expect(mainless.output).not.toContain("FAILED")
  expect(newCalls()).toEqual([])
}, 60_000)

test("in a terminal, Enter keeps the chosen sign-in and Enter at the snapshot question with none on boat builds it; with the receipt lacking tailscale, setup asks to build it again, and n leaves the snapshot as it is and setup at 1", async () => {
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  expect(setup(hubFlags()).status).toBe(1)
  const before = chosen()

  const built = inSetup()
  await built.shows(`${KEEP}${hub.url}, profile ${before.profile})? [Y/n] `)
  built.type("\r")
  await built.shows(`Build the snapshot a-snapshot now? ${STARTS}`)
  built.type("\r")
  expect(await built.exited).toBe(0)
  built.close()
  expect(made()).toEqual(["a-snapshot-build"])
  expect(chosen()).toEqual(before)

  const receipt = JSON.parse(readFileSync(join(lead, "snapshot.json"), "utf8"))
  expect(receipt.holds).toContain("tailscale")
  const lacking = receipt.holds.filter((tool: string) => tool !== "tailscale")
  writeFileSync(join(lead, "snapshot.json"), JSON.stringify({ ...receipt, holds: lacking }))
  const rebuild = inSetup()
  await rebuild.shows("? [Y/n] ")
  rebuild.type("\r")
  await rebuild.shows(
    `The snapshot a-snapshot holds no tailscale, which the hub over Tailscale needs. Build it again now? ${STARTS}`,
  )
  rebuild.type("n\r")
  expect(await rebuild.exited).toBe(1)
  rebuild.close()
  expect(made()).toEqual(["a-snapshot-build"])
}, 60_000)

test("in a terminal, n at the keep question asks how the VMs sign in again, and so does --reconfigure, Enter keeping the profile's hub over Tailscale; answer 2 asks where the hub runs, and on another machine asks its address and tag and replaces the profile's; a new tag asks a new auth key, which replaces the stored one; an address that is no http or https URL is asked again naming why; answer 1 sets the hub up here, so with no cliproxyapi it names it, asks no address and keeps the profile; a hidden answer never shows in the terminal", async () => {
  secret("hub-key", HUB_KEY)
  expect(setup(hubFlags()).status).toBe(1)
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const { profile } = chosen()

  const changed = inSetup()
  await changed.shows(`${KEEP}${hub.url}, profile ${profile})? [Y/n] `)
  changed.type("n\r")
  await changed.shows(QUESTION)
  await changed.shows("Choose 1, 2 or 3 [2]: ")
  changed.type("\r")
  await changed.shows(WHERE)
  await changed.shows("Choose 1 or 2 [")
  changed.type("2\r")
  await changed.shows(`The hub's address [${hub.url}]: `)
  changed.type("ftp://localhost\r")
  await changed.shows("an http or https URL")
  await changed.shows(`The hub's address [${hub.url}]: `, 2)
  changed.type(`${hub.url}\r`)
  await changed.shows("The tag the VMs join your tailnet with [tag:test]: ")
  changed.type("tag:other\r")
  await changed.shows(
    "A reusable auth key for tag:other, from your tailnet's keys page (input hidden): ",
  )
  changed.type(`${AUTH_KEY}\r`)
  expect(await changed.exited).toBe(0)
  changed.close()
  expect(changed.output()).not.toContain(AUTH_KEY)
  expect(chosen()).toEqual({
    profile,
    hub: { transport: "tailscale", url: hub.url, tag: "tag:other" },
  })
  expect(stored(profile, "tailscale-auth-key")).toBe(AUTH_KEY)

  const again = inSetup("--reconfigure")
  await again.shows(QUESTION)
  await again.shows("Choose 1, 2 or 3 [2]: ")
  again.type("\r")
  await again.shows("Choose 1 or 2 [")
  again.type("2\r")
  await again.shows(`The hub's address [${hub.url}]: `)
  again.type("\r")
  await again.shows("The tag the VMs join your tailnet with [tag:other]: ")
  again.type("tag:test\r")
  await again.shows(
    "A reusable auth key for tag:test, from your tailnet's keys page (input hidden): ",
  )
  again.type(`${NEW_AUTH_KEY}\r`)
  expect(await again.exited).toBe(0)
  again.close()
  expect(again.output()).not.toContain(KEEP)
  expect(chosen().hub).toEqual({ transport: "tailscale", url: hub.url, tag: "tag:test" })
  expect(stored(profile, "tailscale-auth-key")).toBe(NEW_AUTH_KEY)

  const forward = inSetup("--reconfigure")
  await forward.shows(QUESTION)
  await forward.shows("Choose 1, 2 or 3 [2]: ")
  forward.type("1\r")
  await forward.shows("missing cliproxyapi: no cliproxyapi on PATH")
  expect(await forward.exited).toBe(1)
  forward.close()
  expect(forward.output()).not.toMatch(
    /Where does the hub run|The hub's address|The tag the VMs join/u,
  )
  expect(chosen()).toEqual({
    profile,
    hub: { transport: "tailscale", url: hub.url, tag: "tag:test" },
  })
}, 60_000)

test("in a terminal, --reconfigure to a hub at another address asks the key that hub accepts and stores it in place of the old hub-key; with the tag unchanged it asks no new auth key and keeps the stored one", async () => {
  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  setup(hubFlags())
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const { profile } = chosen()

  const moved = inSetup("--reconfigure")
  await moved.shows(QUESTION)
  await moved.shows("Choose 1, 2 or 3 [2]: ")
  moved.type("\r")
  await moved.shows("Choose 1 or 2 [")
  moved.type("2\r")
  await moved.shows(`The hub's address [${hub.url}]: `)
  moved.type("http://127.0.0.1:9\r")
  await moved.shows("The tag the VMs join your tailnet with [tag:test]: ")
  moved.type("\r")
  await moved.shows("The key the hub at http://127.0.0.1:9 accepts (input hidden): ")
  moved.type(`${ANOTHER_HUB_KEY}\r`)
  await moved.exited
  moved.close()
  expect(stored(profile, "hub-key")).toBe(ANOTHER_HUB_KEY)
  expect(stored(profile, "tailscale-auth-key")).toBe(AUTH_KEY)
  expect(moved.output()).not.toContain("A reusable auth key for")
}, 60_000)

function claudeOnPath(): string {
  const ran = join(state, "setup-token")
  executable(
    join(scratch, "fake bin", "claude"),
    `#!/bin/sh\n[ "$1" = setup-token ] || exit 0\nif [ -t 0 ] && [ -t 1 ]; then held=terminal; else held=none; fi\necho "$* $held" >> '${ran}'\necho "a made-up browser sign-in is done"\n`,
  )
  return ran
}

test("setup --logins codex alone, or --logins claude beside a hub flag, is refused and writes no file; with no claude on PATH, setup --logins claude in a terminal names installing Claude Code and asks for no token; without a terminal it writes the copies profile, runs no claude setup-token and names claude setup-token and pstack secret set claude-token; then in a terminal, Enter at the keep question asks for the missing token and stores the paste", async () => {
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const codex = setup(["--logins", "codex"])
  expect(codex.status, codex.output).toBe(1)
  expect(codex.output).toContain("--logins names claude, every card's review's host")
  const both = setup(["--logins", "claude", "--hub-url", hub.url])
  expect(both.status, both.output).toBe(1)
  expect(both.output).toContain("--logins and the hub's flags name two modes")
  expect(files(lead)).toEqual([])
  expect(files(env.XDG_CONFIG_HOME ?? "")).toEqual([])

  const uninstalled = inSetup("--logins", "claude")
  await uninstalled.shows(
    "missing claude: no claude on PATH; next: npm install -g @anthropic-ai/claude-code",
  )
  expect(await uninstalled.exited).toBe(1)
  uninstalled.close()
  expect(uninstalled.output()).not.toContain(MAKE_TOKEN)
  expect(uninstalled.output()).not.toContain(PASTE_TOKEN)

  const ran = claudeOnPath()
  const away = setup(["--logins", "claude"])
  expect(away.status, away.output).toBe(1)
  const { profile, held } = written()
  expect(held).toEqual({ logins: ["claude"] })
  expect(away.output).toMatch(
    new RegExp(
      `^missing the VMs' sign-in: profile ${profile} holds no claude-token; next: .*claude setup-token in a terminal, then pstack secret set claude-token$`,
      "mu",
    ),
  )
  expect(away.output).toMatch(/^not ready$/mu)
  expect(existsSync(ran)).toBe(false)

  const kept = inSetup()
  await kept.shows(`Keep the VMs' sign-in (login copies for claude, profile ${profile})? [Y/n] `)
  kept.type("\r")
  await kept.shows(MAKE_TOKEN)
  kept.type("\r")
  await kept.shows(PASTE_TOKEN)
  kept.type(`${CLAUDE_TOKEN}\r`)
  expect(await kept.exited).toBe(0)
  kept.close()
  expect(readFileSync(ran, "utf8")).toBe("setup-token terminal\n")
  expect(stored(profile, "claude-token")).toBe(CLAUDE_TOKEN)
}, 60_000)

test("in a terminal, setup --logins claude runs claude setup-token here with the terminal handed over, then stores the pasted token, which never shows; Enter at the keep question then asks nothing more and ends 0; --reconfigure with Enter, which keeps login copies, asks for the token again and replaces it, with n running no second claude setup-token", async () => {
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  const ran = claudeOnPath()

  const signed = inSetup("--logins", "claude")
  await signed.shows(MAKE_TOKEN)
  signed.type("\r")
  await signed.shows(PASTE_TOKEN)
  signed.type(`${CLAUDE_TOKEN}\r`)
  expect(await signed.exited).toBe(0)
  signed.close()
  expect(signed.output()).not.toContain(CLAUDE_TOKEN)
  expect(readFileSync(ran, "utf8")).toBe("setup-token terminal\n")
  const { profile, held } = written()
  expect(held).toEqual({ logins: ["claude"] })
  expect(stored(profile, "claude-token")).toBe(CLAUDE_TOKEN)

  const kept = inSetup()
  await kept.shows(`Keep the VMs' sign-in (login copies for claude, profile ${profile})? [Y/n] `)
  kept.type("\r")
  expect(await kept.exited).toBe(0)
  kept.close()
  expect(kept.output()).not.toContain(MAKE_TOKEN)
  expect(kept.output()).not.toContain(PASTE_TOKEN)

  const rotated = inSetup("--reconfigure")
  await rotated.shows(QUESTION)
  await rotated.shows("Choose 1, 2 or 3 [3]: ")
  rotated.type("\r")
  await rotated.shows(MAKE_TOKEN)
  rotated.type("n\r")
  await rotated.shows(PASTE_TOKEN)
  rotated.type(`${ROTATED_TOKEN}\r`)
  expect(await rotated.exited).toBe(0)
  rotated.close()
  expect(rotated.output()).not.toContain(ROTATED_TOKEN)
  expect(readFileSync(ran, "utf8")).toBe("setup-token terminal\n")
  expect(written()).toEqual({ profile, held: { logins: ["claude"] } })
  expect(stored(profile, "claude-token")).toBe(ROTATED_TOKEN)
}, 60_000)

test("in a terminal, claude setup-token exiting 1 ends the VMs' sign-in naming it: no paste prompt, no sign-in.json, and setup ends not ready with 1", async () => {
  mkdirSync(join(state, "saved", "a-snapshot"), { recursive: true })
  executable(
    join(scratch, "fake bin", "claude"),
    '#!/bin/sh\n[ "$1" = setup-token ] || exit 0\necho "a made-up browser sign-in was cancelled"\nexit 1\n',
  )
  const failed = inSetup("--logins", "claude")
  await failed.shows(MAKE_TOKEN)
  failed.type("\r")
  await failed.shows("not ready")
  expect(await failed.exited).toBe(1)
  failed.close()
  expect(failed.output()).not.toContain(PASTE_TOKEN)
  expect(failed.output()).toContain(
    "missing the VMs' sign-in: claude setup-token, exit 1; next: claude setup-token in a terminal, then pstack setup",
  )
  expect(existsSync(join(lead, "sign-in.json"))).toBe(false)
}, 60_000)

test("a sign-in that fails leaves sign-in.json and the profile byte-for-byte as they were: --reconfigure to login copies whose pasted token is refused three times, and --profile zeta with a --hub-url that is no URL, which writes no zeta profile", async () => {
  claudeOnPath()
  setup(["--logins", "claude,codex"])
  secret("claude-token", CLAUDE_TOKEN)
  const { profile } = written()
  const profiles = join(env.XDG_CONFIG_HOME ?? "", "pstack", "profiles")
  const paths = [join(lead, "sign-in.json"), join(profiles, `${profile}.json`)]
  const bytes = (): readonly string[] => paths.map((path) => readFileSync(path, "utf8"))
  const copies = bytes()

  const refused = inSetup("--reconfigure")
  await refused.shows(QUESTION)
  await refused.shows("Choose 1, 2 or 3 [3]: ")
  refused.type("\r")
  await refused.shows(MAKE_TOKEN)
  refused.type("n\r")
  for (const times of [1, 2, 3]) {
    await refused.shows(PASTE_TOKEN, times)
    refused.type("\r")
  }
  expect(await refused.exited).toBe(1)
  refused.close()
  expect(refused.output()).toContain("an empty value")
  expect(bytes()).toEqual(copies)

  secret("hub-key", HUB_KEY)
  secret("tailscale-auth-key", AUTH_KEY)
  setup(hubFlags())
  const hubbed = bytes()
  const invalid = setup(["--profile", "zeta", "--hub-url", "invalid"])
  expect(invalid.status, invalid.output).toBe(1)
  expect(invalid.output).toContain("an http or https URL")
  expect(bytes()).toEqual(hubbed)
  expect(existsSync(join(profiles, "zeta.json"))).toBe(false)
}, 60_000)

test("a step that stops leaves only its own item, offers no snapshot and setup still ends not ready: --hub forward with no cliproxyapi names it and no missing profile, and --logins claude with no claude names installing it and no VMs' sign-in", async () => {
  const forward = inSetup("--hub", "forward")
  await forward.shows("not ready")
  expect(await forward.exited).toBe(1)
  forward.close()
  expect(forward.output()).toContain("missing cliproxyapi: no cliproxyapi on PATH")
  expect(forward.output()).not.toContain("no profile")
  expect(forward.output()).not.toContain("Build the snapshot")

  const uninstalled = inSetup("--logins", "claude")
  await uninstalled.shows("not ready")
  expect(await uninstalled.exited).toBe(1)
  uninstalled.close()
  expect(uninstalled.output()).toContain(
    "missing claude: no claude on PATH; next: npm install -g @anthropic-ai/claude-code",
  )
  expect(uninstalled.output()).not.toContain("missing the VMs' sign-in")
  expect(uninstalled.output()).not.toContain("Build the snapshot")
}, 60_000)
