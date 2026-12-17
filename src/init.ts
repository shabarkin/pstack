import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"

import { repositoryRoot } from "./repo"
import { fail, say } from "./step"

const PSTACK = resolve(import.meta.dir, "..")
const TEMPLATES = ["pstack.config.ts", ".dev/README.md", ".dev/REVIEW-RULES.md"]
const LEDGER = [".dev/todo/.gitkeep", ".dev/done/.gitkeep"]
const ROLES = ["dev-lead", "dev-shape", "dev-build", "dev-review"]
const HOSTS = [".agents/skills", ".claude/skills"]

const placed = (root: string, path: string): string => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  return join(root, path)
}

function real(root: string, path: string): string {
  if (path === ".") return realpathSync(root)
  const at = join(root, path)
  return existsSync(at) ? realpathSync(at) : join(real(root, dirname(path)), basename(path))
}

export async function main(): Promise<void> {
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
  for (const path of TEMPLATES) {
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
}
