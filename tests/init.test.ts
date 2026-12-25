import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { loadConfig } from "../src/config"
import { inTerminal } from "./terminal"

const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")
const SKILLS = resolve(import.meta.dir, "..", "skills")
const ROLES = ["dev-build", "dev-lead", "dev-review", "dev-shape"]
const HOSTS = [".agents/skills", ".claude/skills"]

let scratch: string
let root: string
let home: string
let env: Record<string, string>

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pstack init ")))
  root = join(scratch, "a service")
  home = join(scratch, "home")
  mkdirSync(root)
  mkdirSync(home)
  writeFileSync(join(scratch, "gitconfig"), "[user]\n  name = test\n  email = test@localhost\n")
  const kept = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:GIT|PSTACK)_/u.test(entry[0]),
  )
  env = {
    ...Object.fromEntries(kept),
    HOME: home,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  }
  git("init", "--quiet", "--initial-branch=main")
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function gitIn(cwd: string, ...args: string[]): string {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`)
  return ran.stdout
}

const git = (...args: string[]): string => gitIn(root, ...args)

function initIn(
  cwd: string,
  ...args: string[]
): { readonly status: number | null; readonly output: string } {
  const ran = spawnSync(process.execPath, ["run", PSTACK, "init", ...args], {
    cwd,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

function pstack(...args: string[]): { readonly status: number | null; readonly output: string } {
  const ran = spawnSync(process.execPath, ["run", PSTACK, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` }
}

function repository(path: string, origin?: string): string {
  mkdirSync(path, { recursive: true })
  gitIn(path, "init", "--quiet", "--initial-branch=main")
  if (origin !== undefined) gitIn(path, "remote", "add", "origin", origin)
  return path
}

const identity = (address: string): string =>
  createHash("sha256").update(address).digest("hex").slice(0, 8)

function files(dir = root): Readonly<Record<string, string>> {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => dir !== root || name !== ".git")
      .flatMap((name) => {
        const path = join(dir, name)
        const stat = lstatSync(path)
        const shown = path.slice(root.length + 1)
        if (stat.isSymbolicLink()) return [[shown, `-> ${readlinkSync(path)}`]]
        if (stat.isDirectory()) return [[`${shown}/`, ""], ...Object.entries(files(path))]
        return [[shown, readFileSync(path, "utf8")]]
      }),
  )
}

const headings = (path: string): readonly string[] =>
  readFileSync(join(root, path), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("## "))

test("pstack init in an empty git repository writes a config pstack loads with the local runner, a ledger whose board is empty and the places the skills read, and links the four skills for every host, writing nothing outside the repository", () => {
  const ran = pstack("init")
  expect(ran.status, ran.output).toBe(0)
  const config = loadConfig(root)
  expect(config.card.runner).toBe("local")
  expect(config.runners.boat).toBeUndefined()
  for (const host of HOSTS) {
    for (const role of ROLES) {
      const link = join(root, host, role)
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true)
      expect(realpathSync(link)).toBe(realpathSync(join(SKILLS, role)))
    }
  }
  expect(headings(".dev/README.md")).toEqual(["## Skills", "## Working with the owner"])
  expect(headings(".dev/REVIEW-RULES.md")).toEqual(["## Judge", "## Blocking"])
  expect(readdirSync(join(root, ".dev", "todo"))).toEqual([".gitkeep"])
  expect(readdirSync(join(root, ".dev", "done"))).toEqual([".gitkeep"])
  expect(readdirSync(home)).toEqual([])
  expect(ran.output).toContain(`lead outside the repository, to ${realpathSync(SKILLS)}`)

  git("add", "-A")
  git("commit", "--quiet", "-m", "pstack init")
  const board = pstack("board", "--json")
  expect(board.status, board.output).toBe(0)
  expect(JSON.parse(board.output)).toMatchObject({
    base: "main",
    features: [],
    cards: [],
    plans: [],
    lanes: [],
    problems: [],
  })
}, 30_000)

test("pstack init --runner boat writes a config pstack loads with the boat runner, its checkout the folder's name made a VM name and its snapshot that name and origin's identity, every other boat key at its default, and prints the next steps; one folder name with two origins gives two snapshots, two clones of one repository one, a folder named job checks out as job-repo, and with no origin it refuses, naming git remote add origin and writing nothing", () => {
  git("remote", "add", "origin", "git@GitHub.com:acme/app.git")
  const ran = initIn(root, "--runner", "boat")
  expect(ran.status, ran.output).toBe(0)
  const config = loadConfig(root)
  expect(config.card.runner).toBe("boat")
  expect(config.runners.boat).toEqual({
    snapshot: `a-service-${identity("github.com/acme/app")}`,
    checkout: "a-service",
    prelude: "",
    results: "PSTACK_OUT",
    clean: "",
    warm: [],
    snapshotType: "default",
  })
  expect(ran.output).toContain(`from the snapshot a-service-${identity("github.com/acme/app")}`)
  expect(ran.output).toContain("pstack vm health")

  const other = repository(join(scratch, "other", "a service"), "https://github.com/acme/other")
  const clone = repository(join(scratch, "clone", "a service"), "https://github.com/acme/app")
  const job = repository(join(scratch, "job"), "https://github.com/acme/job.git")
  for (const dir of [other, clone, job]) {
    const made = initIn(dir, "--runner", "boat")
    expect(made.status, made.output).toBe(0)
  }
  expect(loadConfig(other).runners.boat?.snapshot).toBe(
    `a-service-${identity("github.com/acme/other")}`,
  )
  expect(loadConfig(clone).runners.boat?.snapshot).toBe(config.runners.boat?.snapshot)
  expect(loadConfig(job).runners.boat).toMatchObject({
    checkout: "job-repo",
    snapshot: `job-repo-${identity("github.com/acme/job")}`,
  })

  const lone = repository(join(scratch, "lone"))
  const refused = initIn(lone, "--runner", "boat")
  expect(refused.status).not.toBe(0)
  expect(refused.output).toContain("git remote add origin <url>")
  expect(readdirSync(lone)).toEqual([".git"])
}, 30_000)

test("pstack init with no --runner and no terminal writes the local runner and names --runner boat, and in a terminal asks where card jobs run and writes the boat runner on 2", async () => {
  git("remote", "add", "origin", "https://github.com/acme/app.git")
  const plain = initIn(root)
  expect(plain.status, plain.output).toBe(0)
  expect(loadConfig(root).card.runner).toBe("local")
  expect(plain.output).toContain("--runner boat")

  const asked = repository(join(scratch, "asked", "a service"), "https://github.com/acme/app.git")
  const terminal = inTerminal([process.execPath, "run", PSTACK, "init"], { cwd: asked, env })
  try {
    await terminal.shows("Where do card jobs run?")
    await terminal.shows("Choose 1 or 2 [1]: ")
    terminal.type("2\r")
    expect(await terminal.exited).toBe(0)
  } finally {
    terminal.close()
  }
  const config = loadConfig(asked)
  expect(config.card.runner).toBe("boat")
  expect(config.runners.boat?.checkout).toBe("a-service")
}, 30_000)

test("pstack init where a file it writes exists exits non-zero, names that file and changes nothing", () => {
  expect(pstack("init").status).toBe(0)
  const first = files()
  const again = pstack("init")
  expect(again.status).not.toBe(0)
  expect(again.output).toContain("pstack.config.ts")
  expect(files()).toEqual(first)

  for (const path of ["pstack.config.ts", ".dev", ".agents", ".claude"]) {
    rmSync(join(root, path), { recursive: true })
  }
  mkdirSync(join(root, ".claude", "skills", "dev-review"), { recursive: true })
  writeFileSync(join(root, ".claude", "skills", "dev-review", "SKILL.md"), "# our own review\n")
  mkdirSync(join(root, ".dev", "done"), { recursive: true })
  writeFileSync(join(root, ".dev", "done", ".gitkeep"), "")
  const before = files()
  const taken = pstack("init")
  expect(taken.status).not.toBe(0)
  expect(taken.output).toContain(".claude/skills/dev-review")
  expect(taken.output).toContain(".dev/done/.gitkeep")
  expect(taken.output).not.toContain("pstack.config.ts")
  expect(files()).toEqual(before)
}, 30_000)

test("pstack init links each skill once where one host's skills folder is a link to another's, and refuses, writing nothing, where a host's folder leads out of the repository", () => {
  mkdirSync(join(root, ".agents", "skills"), { recursive: true })
  mkdirSync(join(root, ".claude"))
  symlinkSync(join("..", ".agents", "skills"), join(root, ".claude", "skills"))
  const shared = pstack("init")
  expect(shared.status, shared.output).toBe(0)
  for (const role of ROLES) {
    expect(realpathSync(join(root, ".claude", "skills", role))).toBe(
      realpathSync(join(SKILLS, role)),
    )
  }
  expect(readdirSync(join(root, ".agents", "skills")).sort()).toEqual(ROLES)

  for (const path of ["pstack.config.ts", ".dev", ".agents", ".claude"]) {
    rmSync(join(root, path), { recursive: true })
  }
  const elsewhere = join(scratch, "elsewhere")
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(root, ".claude"))
  const before = files()
  const out = pstack("init")
  expect(out.status).not.toBe(0)
  expect(out.output).toContain(".claude/skills")
  expect(files()).toEqual(before)
  expect(readdirSync(elsewhere)).toEqual([])
}, 30_000)

test("pstack init from a pstack inside the repository links the skills relative to the repository, so a clone of the commit holds skills that resolve in it and the ledger's empty folders", () => {
  const own = join(root, "tools", "pstack")
  for (const folder of ["src", "skills", "templates"]) {
    cpSync(resolve(SKILLS, "..", folder), join(own, folder), { recursive: true })
  }
  const ran = spawnSync(process.execPath, ["run", join(own, "src", "pstack.ts"), "init"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0)
  expect(`${ran.stdout}${ran.stderr}`).not.toContain("outside the repository")
  expect(readlinkSync(join(root, ".agents", "skills", "dev-lead"))).toBe(
    join("..", "..", "tools", "pstack", "skills", "dev-lead"),
  )
  git("add", "-A")
  git("commit", "--quiet", "-m", "pstack init")
  const clone = join(scratch, "a clone")
  git("clone", "--quiet", root, clone)
  for (const host of HOSTS) {
    for (const role of ROLES) {
      expect(realpathSync(join(clone, host, role))).toBe(
        realpathSync(join(clone, "tools", "pstack", "skills", role)),
      )
    }
  }
  expect(existsSync(join(clone, ".dev", "todo"))).toBe(true)
  expect(existsSync(join(clone, ".dev", "done"))).toBe(true)
}, 30_000)
