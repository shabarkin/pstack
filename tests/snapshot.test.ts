import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { standInBoat } from "./boat"
import { CHECKOUT, COPIES, PSTACK, signIn, TOKEN, writeConfig } from "./vm"

const GATE_EXIT = 69
const PASSED =
  "== build: exit 0, $1.25, 12 turns\nbuilt\n== review-1: exit 0, $0.5, 3 turns\nREVIEW-VERDICT: PASS\n"

let scratch: string
let root: string
let state: string
let lead: string
let env: Record<string, string>

function git(args: readonly string[], cwd = root): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout.trim()
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "snapshot "))
  root = join(scratch, "the service")
  state = join(scratch, "boat state")
  lead = join(root, ".git", "pstack")
  const home = join(scratch, "home")
  const bin = join(scratch, "fake bin")
  for (const folder of [root, home, bin, state]) mkdirSync(folder, { recursive: true })
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  writeFileSync(join(bin, "boat"), `#!/bin/sh\n${standInBoat(CHECKOUT)}\n`)
  chmodSync(join(bin, "boat"), 0o755)
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    PATH: `${bin}:/usr/bin:/bin`,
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
  signIn(root, env, COPIES, { "claude-token": TOKEN })
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function vm(args: readonly string[]): { readonly status: number | null; readonly output: string } {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "vm", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

const setup = (tools: readonly string[]): string => `set -e
git clone -q -b main "$HOME/job/repo.bundle" "$HOME/${CHECKOUT}"
mkdir -p "$HOME/.local/bin"
for tool in ${tools.join(" ")}; do printf '#!/bin/sh\\n' > "$HOME/.local/bin/$tool"; chmod +x "$HOME/.local/bin/$tool"; done
`

// why: a VM's installers fetch from the network; each fake leaves an empty command in ~/.local/bin, and agy is there already.
const INSTALLERS: Readonly<Record<string, string>> = {
  sudo: 'exec env "$@"',
  "apt-get":
    'for arg in "$@"; do case "$arg" in -* | update | install) ;; *) : > "$HOME/.local/bin/$arg"; chmod +x "$HOME/.local/bin/$arg" ;; esac; done',
  curl: `case "$*" in
  *claude.ai/install.sh*) tool=claude ;;
  *tailscale.com/install.sh*) tool=tailscale ;;
  *) echo "no fake download of $*" >&2; exit 22 ;;
esac
printf ': > "$HOME/.local/bin/%s"; chmod +x "$HOME/.local/bin/%s"\n' "$tool" "$tool"`,
  npm: 'for arg in "$@"; do tool="${arg##*/}"; done; : > "$HOME/.local/bin/$tool"; chmod +x "$HOME/.local/bin/$tool"',
  agy: "",
}

function frames(name: string, output: string, exitCode: number): void {
  mkdirSync(join(state, "frames"), { recursive: true })
  writeFileSync(
    join(state, "frames", name),
    `${JSON.stringify({ type: "stdout", data: output })}\n${JSON.stringify({ type: "exit", exitCode })}\n`,
  )
}

const boatCalls = (): readonly string[] =>
  existsSync(join(state, "args"))
    ? readFileSync(join(state, "args"), "utf8").trim().split("\n")
    : []

const newCalls = (): readonly string[] => boatCalls().filter((call) => call.startsWith("new "))

const made = (): readonly string[] =>
  newCalls().flatMap((call) => /--name (\S+)/u.exec(call)?.[1] ?? [])

const deleted = (): readonly string[] =>
  boatCalls().flatMap((call) => /^delete (\S+) --yes$/u.exec(call)?.[1] ?? [])

const cardLines = (): readonly string[] =>
  existsSync(join(lead, "jobs.jsonl"))
    ? readFileSync(join(lead, "jobs.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.includes('"card-demo"'))
    : []

test("a card job whose snapshot boat does not list exits with the gate's code before card/<id> exists, before its start line and before boat new, naming pstack vm snapshot, also when this clone's receipt names that snapshot; health names the snapshot missing with that next step", () => {
  frames("card-demo", PASSED, 0)
  const unlisted = vm(["card", "demo"])
  mkdirSync(lead, { recursive: true })
  const receipt = {
    snapshot: "a-snapshot",
    at: new Date().toISOString(),
    main: git(["rev-parse", "main"]),
    holds: ["git", "claude", "codex", "agy", "tailscale"],
  }
  writeFileSync(join(lead, "snapshot.json"), `${JSON.stringify(receipt)}\n`)
  const received = vm(["card", "demo"])
  for (const ran of [unlisted, received]) {
    expect(ran.status, ran.output).toBe(GATE_EXIT)
    expect(ran.output).toContain("missing the snapshot: boat lists no a-snapshot")
    expect(ran.output).toContain("; next: pstack vm snapshot")
  }
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  expect(cardLines()).toEqual([])
  expect(made()).toEqual([])

  const health = vm(["health", "--json"])
  const setup = JSON.parse(health.output.trim().split("\n").at(-1) ?? "{}").setup as readonly {
    readonly item: string
    readonly ok: boolean
    readonly next: string | null
  }[]
  expect(health.status).toBe(1)
  expect(setup.find((each) => each.item === "the snapshot")).toMatchObject({
    ok: false,
    next: "pstack vm snapshot",
  })
}, 60_000)

test("vm snapshot records in its receipt the tools its build VM holds after the setup; a card job built by codex on a snapshot whose receipt lacks codex exits with the gate's code before card/<id> exists, its start line and boat new, and a card job starts from the snapshot's saved tree and ends 0", () => {
  writeFileSync(join(root, "setup.sh"), setup(["claude", "agy"]))
  const main = git(["rev-parse", "main"])
  const snapshot = vm(["snapshot"])
  expect(snapshot.status, snapshot.output).toBe(0)
  const receipt = JSON.parse(readFileSync(join(lead, "snapshot.json"), "utf8"))
  expect(receipt).toEqual({
    snapshot: "a-snapshot",
    at: expect.any(String),
    main,
    holds: expect.arrayContaining(["git", "claude", "agy"]),
  })
  expect(receipt.holds).not.toContain("codex")

  frames("card-demo", PASSED, 0)
  const codex = vm(["card", "demo", "--builder", "codex/gpt-test"])
  expect(codex.status, codex.output).toBe(GATE_EXIT)
  expect(codex.output).toContain("missing the receipt's tools: a-snapshot's receipt holds no codex")
  expect(git(["branch", "--list", "card/demo"])).toBe("")
  expect(cardLines()).toEqual([])
  expect(made()).toEqual(["a-snapshot-build"])

  git(["commit", "--quiet", "--allow-empty", "-m", "main moves past the snapshot"])
  const built = vm(["card", "demo"])
  expect(built.status, built.output).toBe(0)
  expect(made()).toEqual(["a-snapshot-build", "card-demo"])
  expect(newCalls().at(-1)).toContain(" --from a-snapshot ")
  expect(git(["rev-parse", "main"], join(state, "card-demo", CHECKOUT))).toBe(main)
}, 60_000)

test("vm snapshot deletes a leftover build VM only when boat lists it under pstack's label for that snapshot, otherwise refusing with exit 1, naming it, before any VM is deleted or made, and makes its build VM with that label", () => {
  writeFileSync(join(root, "setup.sh"), setup([]))
  const leftover = (labels: readonly string[]) =>
    writeFileSync(
      join(state, "list"),
      JSON.stringify([{ id: "vm-left", name: "a-snapshot-build", state: "idle", labels }]),
    )
  for (const labels of [[], ["pstack-snapshot=b-snapshot"]]) {
    leftover(labels)
    const foreign = vm(["snapshot"])
    expect(foreign.status, foreign.output).toBe(1)
    expect(foreign.output).toContain("vm-left")
  }
  expect(deleted()).toEqual([])
  expect(made()).toEqual([])

  leftover(["pstack-snapshot=a-snapshot"])
  const ours = vm(["snapshot"])
  expect(ours.status, ours.output).toBe(0)
  expect(deleted()).toEqual(["vm-left", "a-snapshot-build"])
  expect(newCalls()).toEqual([expect.stringContaining(" --label pstack-snapshot=a-snapshot ")])
}, 60_000)

test("vm snapshot of a config with no setup and no environment runs pstack's boat-setup.sh on a default VM made with no --environment, which installs each missing tool, clones the bundle's main into ~/<checkout>, sets this clone's git identity and empties ~/job", () => {
  const config = join(root, "pstack.config.ts")
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(/^ {6}(?:environment|setup): .*\n/gmu, ""),
  )
  const bin = join(state, "vm", ".local", "bin")
  mkdirSync(bin, { recursive: true })
  for (const [name, text] of Object.entries(INSTALLERS)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const main = git(["rev-parse", "main"])
  const snapshot = vm(["snapshot"])
  expect(snapshot.status, snapshot.output).toBe(0)
  expect(newCalls()).toEqual([expect.stringContaining(" --type default ")])
  expect(newCalls()[0]).not.toContain("--environment")
  const saved = join(state, "saved", "a-snapshot")
  expect(git(["rev-parse", "HEAD"], join(saved, CHECKOUT))).toBe(main)
  const gitconfig = (key: string) => git(["config", "--file", join(saved, ".gitconfig"), key])
  expect([gitconfig("user.name"), gitconfig("user.email")]).toEqual(["test", "test@localhost"])
  expect(readdirSync(join(saved, "job"))).not.toContain("repo.bundle")
  expect(readdirSync(join(saved, "job"))).not.toContain("setup.sh")
  const receipt = JSON.parse(readFileSync(join(lead, "snapshot.json"), "utf8"))
  expect([...receipt.holds].sort()).toEqual(
    ["agy", "claude", "codex", "curl", "git", "jq", "tailscale"].sort(),
  )
}, 60_000)
