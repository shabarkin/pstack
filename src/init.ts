import { createHash } from "node:crypto"
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"

import { canAsk, choose } from "./ask"
import { CONFIG_FILE } from "./config"
import { repositoryRoot, worktrees } from "./repo"
import { fail, gitNow, say } from "./step"

export const PSTACK = resolve(import.meta.dir, "..")
const TEMPLATES = ["pstack.config.ts", ".dev/README.md", ".dev/REVIEW-RULES.md"]
const LEDGER = [".dev/todo/.gitkeep", ".dev/done/.gitkeep"]
const ROLES = ["dev-lead", "dev-shape", "dev-build", "dev-review"]
const HOSTS = [".agents/skills", ".claude/skills"]

const USAGE = "usage: pstack init [--runner local|boat]"
const RUNNERS = ["local", "boat"] as const
const WHERE = {
  local: "here, in a worktree beside this checkout, with this machine's sign-ins",
  boat: "on boat VMs, one per card job, made from a snapshot of this repository",
}
const COMMIT = "commit what init wrote"
const LINKS = ", but not the skills' links when they lead outside the repository"
const HEALTH = "pstack vm health    what is still missing, and the command for each"
const SETUP = "pstack setup        boat's sign-in, the VMs' sign-in and its secrets, the snapshot"

type Runner = (typeof RUNNERS)[number]

const placed = (root: string, path: string): string => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  return join(root, path)
}

function real(root: string, path: string): string {
  if (path === ".") return realpathSync(root)
  const at = join(root, path)
  return existsSync(at) ? realpathSync(at) : join(real(root, dirname(path)), basename(path))
}

function vmName(folder: string): string {
  const made = folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 54)
    .replace(/^-+|-+$/gu, "")
  if (made === "") return "repo"
  return made === "job" ? "job-repo" : made
}

function identity(origin: string): string {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/]*)(.*)$/iu.exec(origin)
  const scp = /^(?:[^@/]*@)?([^:/]+):(.*)$/u.exec(origin)
  const [host, path] = url
    ? [url[1] ?? "", url[2] ?? ""]
    : scp
      ? [scp[1] ?? "", `/${scp[2] ?? ""}`]
      : ["", origin]
  const address = `${host.toLowerCase()}${path.replace(/\/+$/u, "").replace(/\.git$/u, "")}`
  return createHash("sha256").update(address).digest("hex").slice(0, 8)
}

async function boatRunner(root: string): Promise<{ snapshot: string; checkout: string }> {
  const origin = gitNow(root, ["remote", "get-url", "origin"])
  if (!origin.ok) {
    fail("pstack init --runner boat names its snapshot from origin: git remote add origin <url>")
  }
  const main = (await worktrees(root))[0]?.path ?? root
  const checkout = vmName(basename(main))
  return { snapshot: `${checkout}-${identity(origin.out)}`, checkout }
}

function given(): string | undefined {
  try {
    return parseArgs({ options: { runner: { type: "string" } } }).values.runner
  } catch {
    return fail(USAGE)
  }
}

async function runnerOf(flag: string | undefined): Promise<{ runner: Runner; chosen: boolean }> {
  if (flag !== undefined) {
    return { runner: RUNNERS.find((each) => each === flag) ?? fail(USAGE), chosen: true }
  }
  if (!canAsk()) return { runner: "local", chosen: false }
  const question = {
    text: "Where do card jobs run?",
    answeredBy: "--runner local or --runner boat",
  }
  const picked = await choose(question, [WHERE.local, WHERE.boat], 1)
  return { runner: picked === 2 ? "boat" : "local", chosen: true }
}

function configText(boat: { snapshot: string; checkout: string } | undefined): string {
  const template = readFileSync(join(PSTACK, "templates", CONFIG_FILE), "utf8")
  if (boat === undefined) return template
  return template
    .replace('runner: "local"', 'runner: "boat"')
    .replace(
      "runners: {},",
      `runners: { boat: { snapshot: ${JSON.stringify(boat.snapshot)}, checkout: ${JSON.stringify(boat.checkout)} } },`,
    )
}

export async function main(): Promise<void> {
  const flag = given()
  const root = await repositoryRoot()
  const inside = realpathSync(root) + sep
  const skills = realpathSync(join(PSTACK, "skills"))
  const own = skills.startsWith(inside)
  const folders = new Map<string, string>()
  for (const host of HOSTS) {
    const folder = real(root, host)
    if (!folders.has(folder)) folders.set(folder, host)
  }
  const outside = [...folders].filter(([folder]) => !folder.startsWith(inside))
  const links = [...folders].flatMap(([folder, host]) =>
    ROLES.map((role) => ({ shown: join(host, role), at: join(folder, role), role })),
  )
  const taken = [
    ...outside.map(([, host]) => `${host} (outside the repository)`),
    ...[...TEMPLATES, ...LEDGER].filter((path) =>
      lstatSync(join(root, path), { throwIfNoEntry: false }),
    ),
    ...links
      .filter(({ at }) => lstatSync(at, { throwIfNoEntry: false }) !== undefined)
      .map(({ shown }) => shown),
  ]
  if (taken.length > 0) fail(`pstack init writes over nothing: ${taken.join(", ")} exists`)
  const { runner, chosen } = await runnerOf(flag)
  const boat = runner === "boat" ? await boatRunner(root) : undefined
  writeFileSync(placed(root, CONFIG_FILE), configText(boat), { flag: "wx" })
  for (const path of TEMPLATES.filter((each) => each !== CONFIG_FILE)) {
    copyFileSync(join(PSTACK, "templates", path), placed(root, path), constants.COPYFILE_EXCL)
  }
  for (const path of LEDGER) writeFileSync(placed(root, path), "", { flag: "wx" })
  for (const { at, role } of links) {
    mkdirSync(dirname(at), { recursive: true })
    symlinkSync(own ? relative(dirname(at), join(skills, role)) : join(skills, role), at)
  }
  say(
    `pstack init: ${TEMPLATES.join(", ")}, ${LEDGER.map(dirname).join(", ")} and the skills in ${HOSTS.join(", ")}`,
  )
  if (!own) {
    say(
      `the skills' links lead outside the repository, to ${skills}: leave them out of every commit`,
    )
  }
  say(
    boat === undefined
      ? `card jobs run ${WHERE.local}${chosen ? "" : " (--runner boat runs them on boat VMs)"}`
      : `card jobs run on boat VMs, from the snapshot ${boat.snapshot}`,
  )
  const commit = own ? COMMIT : `${COMMIT}${LINKS}`
  const next = boat === undefined ? [commit, HEALTH] : [commit, SETUP, HEALTH]
  say(["next:", ...next.map((line, at) => `  ${at + 1}. ${line}`)].join("\n"))
}
