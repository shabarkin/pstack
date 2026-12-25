import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import { join, resolve } from "node:path"

import { forwarding, forwardsStopped, SS, standInBoat, standInCurl } from "./boat"
import { chatgptLogin, CODEX } from "./codex"
import { startHub } from "./hub"
import { CLAUDE, SUDO } from "./vm-hosts"
import { CHECKOUT, COPIES, PSTACK, signIn, TOKEN, writeConfig } from "./vm"

const PSTACK_ROOT = resolve(import.meta.dir, "..")
const OWN_REVIEW = "# The service's own review\n"

const REFUSED = String.raw`#!/bin/sh
echo '{"type":"result","is_error":true,"result":"Failed to authenticate. API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired.\"}}","session_id":"s","total_cost_usd":0,"num_turns":1}'
exit 1
`

let scratch: string
let root: string
let state: string
let env: Record<string, string>

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function executable(path: string, body: string): void {
  mkdirSync(resolve(path, ".."), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "boat card ")))
  root = join(scratch, "the service")
  state = join(scratch, "boat state")
  const home = join(scratch, "home")
  const template = join(state, "vm")
  for (const folder of [join(root, ".dev", "todo"), home, join(template, "job")]) {
    mkdirSync(folder, { recursive: true })
  }
  const identity = "[user]\n  name = test\n  email = test@localhost\n"
  writeFileSync(join(scratch, "gitconfig"), identity)
  writeFileSync(join(template, ".gitconfig"), identity)
  executable(join(template, ".local", "bin", "claude"), CLAUDE)
  executable(join(template, ".local", "bin", "codex"), CODEX)
  symlinkSync(Bun.which("jq") ?? "jq", join(template, ".local", "bin", "jq"))
  executable(join(scratch, "fake bin", "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT)}\n`)
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:GIT|PSTACK|ANTHROPIC|CLAUDE|CODEX|XDG)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    PATH: `${join(scratch, "fake bin")}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    BOAT_STATE: state,
    BOAT_BUN: process.execPath,
    PSTACK_SECRET_STORE: "file",
  }
  git(["init", "--quiet", "--bare", "--initial-branch=main", join(scratch, "origin.git")], scratch)
  git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(
    join(root, ".dev", "todo", "demo.md"),
    "---\ncreated: 2026-01-01\nkind: chore\npriority: low\ntouches: [service.txt]\n---\n\n# A demo card\n",
  )
  writeFileSync(join(root, "service.txt"), "a service\n")
  writeConfig(root)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "a service with one card"])
  git(["remote", "add", "origin", join(scratch, "origin.git")])
  git(["clone", "--quiet", root, join(template, CHECKOUT)], scratch)
  signIn(root, env, COPIES, { "claude-token": TOKEN })
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function card(...args: readonly string[]): {
  readonly status: number | null
  readonly output: string
} {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "vm", "card", "demo", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const onVm = (...path: readonly string[]): string => join(state, "card-demo", ...path)

const text = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "")

const seen = (host: string): string => text(onVm("seen", `${host}.env`))

const holding = (value: string): readonly string[] => {
  const ran = spawnSync("grep", ["-rlF", "--exclude-dir=seen", value, onVm()], {
    encoding: "utf8",
  })
  return ran.stdout.split("\n").filter(Boolean)
}

const homeLog = (): string => text(join(root, ".git", "pstack", "logs", "vm", "card-demo.log"))

const placedHosts = (): readonly string[] =>
  ["claude", "codex", "agy"].filter((host) => existsSync(onVm("job", host)))

const read = (role: string, what: "skill" | "ledger"): string | undefined => {
  const file = onVm("read", `${role}.${what}`)
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}

const pstack = (...path: readonly string[]): string =>
  readFileSync(join(PSTACK_ROOT, ...path), "utf8")

const committed = (): readonly string[] =>
  git(["rev-list", "main..card/demo"])
    .split("\n")
    .flatMap((sha) =>
      git(["show", "--stat", "--no-renames", "--name-only", "--format=", sha]).split("\n"),
    )

function passed(ran = card()): void {
  expect(ran.status, ran.output).toBe(0)
  const tip = git(["rev-parse", "card/demo"])
  expect(git(["ls-tree", "-r", "--name-only", tip, ".dev"])).toBe(".dev/done/demo.md")
  expect(git(["notes", "--ref=refs/notes/review", "show", tip])).toMatch(/^PASS /u)
}

test("a card job on the stand-in boat in a repository with no committed skill ends 0 with the card in done/ on card/<id> and its PASS note, its host reading dev-build and dev-review from the checkout's .claude/skills/ with LEDGER.md beside their skills/ folder, and no commit taking a link", () => {
  passed()
  for (const role of ["dev-build", "dev-review"]) {
    expect(read(role, "skill")).toBe(pstack("skills", role, "SKILL.md"))
    expect(read(role, "ledger")).toBe(pstack("LEDGER.md"))
  }
  expect(committed()).toEqual([".dev/done/demo.md", ".dev/todo/demo.md"])
}, 60_000)

test("a skill the repository commits under a role's name is the one a card job's host reads on the stand-in boat, and the job leaves it as committed", () => {
  const own = join(root, ".claude", "skills", "dev-review")
  mkdirSync(own, { recursive: true })
  writeFileSync(join(own, "SKILL.md"), OWN_REVIEW)
  git(["add", "-A"])
  git(["commit", "--quiet", "-m", "the service's own review"])
  passed()
  expect(read("dev-build", "skill")).toBe(pstack("skills", "dev-build", "SKILL.md"))
  expect(read("dev-review", "skill")).toBe(OWN_REVIEW)
  const there = onVm(CHECKOUT, ".claude", "skills", "dev-review")
  expect(lstatSync(there).isDirectory()).toBe(true)
  expect(readdirSync(there)).toEqual(["SKILL.md"])
  expect(readFileSync(join(there, "SKILL.md"), "utf8")).toBe(OWN_REVIEW)
  expect(git(["status", "--porcelain"], onVm(CHECKOUT))).toBe("")
  expect(committed()).toEqual([".dev/done/demo.md", ".dev/todo/demo.md"])
}, 60_000)

test("a card job on the stand-in boat with the hub gives each host's turns their own credential: Claude's turns the hub's settings, a Codex builder's turns their own CODEX_HOME and no ANTHROPIC_ variable, and a repository check that prints its environment neither", async () => {
  const hubKey = `made-up-hub-key-${process.pid}`
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), hubKey)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test", "gpt-test"]))
  const hub = await startHub(folder)
  writeConfig(root, "boat", "", ["env"])
  git(["commit", "--quiet", "-am", "a check that prints its environment"])
  try {
    signIn(
      root,
      env,
      { hub: { transport: "tailscale", url: hub.url, tag: "tag:test" } },
      { "hub-key": hubKey, "tailscale-auth-key": `made-up-auth-key-${process.pid}` },
    )
    executable(join(scratch, "fake bin", "sudo"), SUDO)
    executable(join(scratch, "fake bin", "tailscale"), "#!/bin/sh\n")
    passed(card("--builder", "codex/gpt-test"))
  } finally {
    hub.stop()
  }
  expect(seen("claude")).toContain(`ANTHROPIC_AUTH_TOKEN=${hubKey}`)
  expect(seen("codex")).toContain(`CODEX_HOME=${onVm("job", "codex")}`)
  for (const each of [seen("codex"), text(onVm("job", "check-1.out"))]) {
    expect(each).not.toContain(hubKey)
    expect(each).not.toMatch(/^(?:ANTHROPIC_|CLAUDE_CONFIG_DIR=)/mu)
  }
  expect(text(onVm("job", "check-1.out"))).toContain(`HOME=${onVm()}`)
  expect(text(onVm("job", "check-1.out"))).not.toMatch(/^CODEX_HOME=/mu)
}, 60_000)

test("a VM kept after its work failed to come home holds no credential file, transcript, check output or process log but its checkout, start, pid, exit and runner, and the same command run again with the credential rotated brings the branch home, ending 0, its log holding neither value", () => {
  const before = `made-up-claude-${process.pid}-before`
  const after = `made-up-claude-${process.pid}-after`
  mkdirSync(join(state, "lose-out"), { recursive: true })
  writeFileSync(join(state, "lose-out", "card-demo"), "")
  signIn(root, env, COPIES, { "claude-token": before })
  expect(card().status).toBe(1)
  expect(seen("claude")).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${before}`)
  expect(holding(before)).toEqual([])
  expect(readdirSync(onVm("job")).sort()).toEqual(["exit", "pid", "run.sh", "start"])
  expect(
    existsSync(onVm(".ascii", "processes")) ? readdirSync(onVm(".ascii", "processes")) : [],
  ).toEqual([])
  expect(git(["log", "--format=%s", "-1"], onVm(CHECKOUT))).toBe(
    "docs(dev): the demo card is built",
  )

  rmSync(join(state, "lose-out", "card-demo"))
  signIn(root, env, COPIES, { "claude-token": after })
  passed()
  for (const value of [before, after]) expect(homeLog()).not.toContain(value)
  expect(readFileSync(join(state, "args"), "utf8").match(/^new /gmu)).toHaveLength(1)
}, 60_000)

test("a card job with the hub over Tailscale ends 0 through the real runner, Claude's turns signed in to the profile's hub with its hub-key, which the stand-in hub saw alone, and its VM holds Claude's file alone; sudo on the VM ran tailscale up with the auth key from a file, the profile's tag and the job's name, and neither key reaches boat's args, the job's log or boat's log of the job's process on the VM", async () => {
  const hubKey = `made-up-hub-key-${process.pid}`
  const authKey = `made-up-auth-key-${process.pid}`
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), hubKey)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test"]))
  const hub = await startHub(folder)
  try {
    signIn(
      root,
      env,
      { hub: { transport: "tailscale", url: hub.url, tag: "tag:test" } },
      { "hub-key": hubKey, "tailscale-auth-key": authKey },
    )
    executable(join(scratch, "fake bin", "sudo"), SUDO)
    executable(
      join(scratch, "fake bin", "tailscale"),
      '#!/bin/sh\necho "$*" >> "$BOAT_STATE/tailscale"\n',
    )
    passed()
  } finally {
    hub.stop()
  }
  expect(seen("claude")).toContain(`ANTHROPIC_AUTH_TOKEN=${hubKey}\n`)
  expect(seen("claude")).toContain(`ANTHROPIC_BASE_URL=${hub.url}\n`)
  const asked = text(join(folder, "hub seen")).trim().split("\n")
  expect(new Set(asked)).toEqual(new Set([`Bearer ${hubKey}`]))
  expect(text(join(state, "sudo"))).toMatch(
    /^tailscale up --auth-key=file:\S+ --advertise-tags=tag:test --hostname=card-demo --ssh=false --timeout=90s --reset$/mu,
  )
  expect(text(join(state, "auth-key"))).toBe(authKey)
  expect(text(join(state, "tailscale"))).toContain("up ")
  expect(placedHosts()).toEqual(["claude"])
  for (const each of [
    text(join(state, "args")),
    homeLog(),
    text(onVm(".ascii", "processes", "42.log")),
  ]) {
    expect(each).not.toBe("")
    expect(each).not.toContain(hubKey)
    expect(each).not.toContain(authKey)
  }
}, 60_000)

test("a card job signed in with a copy of Claude's login ends 0 through the real runner, Claude's turns alone given CLAUDE_CODE_OAUTH_TOKEN, the profile's claude-token, and no ANTHROPIC_ variable or CLAUDE_CONFIG_DIR, its VM holding that token in job/claude/token and no other host's folder; the token Claude's turn prints reaches neither the repository's check, the job's log here, boat's log of the job's process on the VM, jobs.jsonl nor any commit of the returned branch", () => {
  const token = TOKEN
  writeConfig(root, "boat", "", ["env"])
  git(["commit", "--quiet", "-am", "a check that prints its environment"])
  passed()
  expect(seen("claude")).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${token}\n`)
  expect(seen("claude")).not.toMatch(/^(?:ANTHROPIC_|CLAUDE_CONFIG_DIR=)/mu)
  expect(placedHosts()).toEqual(["claude"])
  expect(text(onVm("job", "claude", "token"))).toBe(token)
  const check = text(onVm("job", "check-1.out"))
  expect(check).toContain(`HOME=${onVm()}`)
  expect(check).not.toMatch(/^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN=|CLAUDE_CONFIG_DIR=)/mu)
  expect(text(onVm("job", "build.err"))).toContain(token)
  expect(homeLog()).not.toBe("")
  for (const each of [
    check,
    homeLog(),
    text(onVm(".ascii", "processes", "42.log")),
    text(join(root, ".git", "pstack", "jobs.jsonl")),
    git(["log", "-p", "main..card/demo"]),
  ]) {
    expect(each).not.toContain(token)
  }
}, 60_000)

test("on a codex/<model> card signed in with a copy of Claude's login, the Codex builder's turns get none of the token, and a review whose Claude turn is refused its sign-in, an expired OAuth token's authentication_error, ends the job 1, the job's log naming Claude's sign-in as refused with pstack setup --reconfigure, and not Codex's", () => {
  const token = TOKEN
  executable(join(state, "vm", ".local", "bin", "claude"), REFUSED)
  const ran = card("--builder", "codex/gpt-test")
  expect(ran.status, ran.output).toBe(1)
  expect(seen("codex")).toContain(`HOME=${onVm()}`)
  expect(seen("codex")).not.toContain(token)
  expect(seen("codex")).not.toMatch(/^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN=|CLAUDE_CONFIG_DIR=)/mu)
  expect(homeLog()).toContain(
    "== claude: the VM's sign-in was refused: pstack setup --reconfigure\n",
  )
  expect(homeLog()).not.toContain("== codex: the VM's sign-in was refused")
}, 60_000)

test("a card job with the hub through boat's forward starts boat forward <vm> --reverse --local <port> before the job's command, the VM's probe answers through that forward's listener, no forward runs once the job ended, and it ends 0 with its commit home, the card in done/ and a PASS note, the hub-key in no boat call's arguments", async () => {
  const hubKey = `made-up-hub-key-${process.pid}-forward`
  const folder = join(scratch, "hub")
  mkdirSync(folder)
  writeFileSync(join(folder, "hub key"), hubKey)
  writeFileSync(join(folder, "hub models"), JSON.stringify(["claude-test"]))
  const hub = await startHub(folder)
  const port = new URL(hub.url).port
  try {
    signIn(root, env, { hub: { transport: "forward", port: Number(port) } }, { "hub-key": hubKey })
    executable(join(scratch, "fake bin", "sudo"), SUDO)
    executable(join(scratch, "fake bin", "ss"), SS)
    executable(join(scratch, "fake bin", "curl"), standInCurl())
    passed()
  } finally {
    hub.stop()
  }
  const calls = text(join(state, "args")).split("\n")
  const forwarded = calls.indexOf(`forward card-demo --reverse --local ${port}`)
  expect(forwarded).toBeGreaterThan(-1)
  expect(forwarded).toBeLessThan(
    calls.findIndex((call) => call.startsWith("exec card-demo --detach")),
  )
  expect(text(join(state, "probes"))).toBe(`${port} ${text(onVm("listen", port)).trim()}\n`)
  expect(forwardsStopped(state)).toHaveLength(1)
  expect(forwarding(state)).toEqual([])
  expect(seen("claude")).toContain(`ANTHROPIC_BASE_URL=http://127.0.0.1:${port}\n`)
  expect(text(join(state, "args"))).not.toContain(hubKey)
}, 60_000)

test("a codex/<model> card job signed in with copies of Claude's and Codex's logins ends 0 through the real runner, Codex's turns reading a ~/job/codex/auth.json of the user's auth_mode and tokens with an empty refresh token, the user's own file unchanged and no codex app-server run here; a claude/ card and a fast landing's review get no Codex copy, and no token reaches the job's log here, boat's log of the job's process, jobs.jsonl or a commit", () => {
  const now = Math.floor(Date.now() / 1000)
  const login = chatgptLogin(now - 60, now + 10 * 24 * 60 * 60, String(process.pid))
  const { tokens } = login
  const codexHome = env.CODEX_HOME ?? ""
  const file = join(codexHome, "auth.json")
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(file, JSON.stringify(login, null, 2))
  const user = readFileSync(file, "utf8")
  const calls = join(scratch, "codex calls")
  mkdirSync(calls)
  env = { ...env, FAKE_CODEX: calls }
  executable(join(scratch, "fake bin", "codex"), CODEX)
  signIn(root, env, { logins: ["claude", "codex"] }, { "claude-token": TOKEN })

  const review = spawnSync(
    process.execPath,
    ["run", PSTACK, "vm", "job", "review-demo", "main", "--sign-in", "claude", "--", "true"],
    { cwd: root, env, encoding: "utf8" },
  )
  expect(review.status, `${review.stdout}${review.stderr}`).toBe(0)
  const claudeCard = spawnSync(process.execPath, ["run", PSTACK, "vm", "card", "other"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  expect(claudeCard.status, `${claudeCard.stdout}${claudeCard.stderr}`).toBe(0)
  for (const vm of ["review-demo", "card-other"]) {
    expect(readdirSync(join(state, vm, "job")).filter((each) => each === "codex")).toEqual([])
    expect(existsSync(join(state, vm, "job", "claude", "token"))).toBe(true)
  }

  passed(card("--builder", "codex/gpt-test"))
  expect(JSON.parse(text(onVm("seen", "codex-auth.json")))).toEqual({
    auth_mode: "chatgpt",
    tokens: { ...tokens, refresh_token: "" },
  })
  expect(placedHosts()).toEqual(["claude", "codex"])
  expect(readFileSync(file, "utf8")).toBe(user)
  expect(existsSync(join(calls, "calls"))).toBe(false)
  expect(text(onVm("job", "build.err"))).toContain(tokens.access_token)
  expect(holding(tokens.refresh_token)).toEqual([])
  for (const each of [
    homeLog(),
    text(onVm(".ascii", "processes", "42.log")),
    text(join(root, ".git", "pstack", "jobs.jsonl")),
    git(["log", "-p", "main..card/demo"]),
  ]) {
    for (const value of Object.values(tokens)) expect(each).not.toContain(value)
  }
}, 60_000)
