import { repositoryRoot } from "./repo"
import { fail, git, run, say, script, stop } from "./step"

export const REVIEW_NOTES = "refs/notes/review"

export const PASS_NOTE = /^PASS \d{4}-\d{2}-\d{2} \S/u
const VERDICT = "REVIEW-VERDICT: PASS"
const USAGE = "usage: pstack review-note add card/<id>"

export async function notePass(root: string, commit: string, reviewer: string): Promise<void> {
  const text = `PASS ${new Date().toISOString().slice(0, 10)} ${reviewer}`
  await git(root, ["notes", `--ref=${REVIEW_NOTES}`, "add", "--force", "--message", text, commit])
}

export async function hasPass(root: string, commit: string): Promise<boolean> {
  const ran = await run(
    `review note of ${commit}`,
    ["git", "notes", `--ref=${REVIEW_NOTES}`, "show", commit],
    { cwd: root, quiet: true },
  )
  if (ran.code > 1) stop(ran)
  return ran.code === 0 && PASS_NOTE.test(ran.stdout)
}

export function passedBy(card: string): string | undefined {
  const lines = card.split("\n")
  const block = lines.lastIndexOf("## Review")
  const verdict = lines.slice(block + 1).find((line) => line.trim().length > 0)
  if (block < 0 || verdict?.trimEnd().endsWith(VERDICT) !== true) return undefined
  return verdict.split(",")[1]?.trim() || undefined
}

async function add(root: string, ref: string): Promise<void> {
  const id = /^card\/([a-z0-9][a-z0-9-]*)$/u.exec(ref)?.[1]
  if (id === undefined) fail(USAGE)
  const tip = await git(root, ["rev-parse", "--verify", `refs/heads/${ref}^{commit}`])
  const path = (await git(root, ["ls-tree", "-r", "--name-only", tip, "--", ".dev"]))
    .split("\n")
    .find((file) => file.endsWith(`/${id}.md`))
  if (path === undefined) fail(`${ref} holds no card ${id}.md under .dev/`)
  const reviewer = passedBy(await git(root, ["show", `${tip}:${path}`]))
  if (reviewer === undefined) {
    fail(`the last ## Review block of ${path} at ${tip.slice(0, 10)} is no ${VERDICT}`)
  }
  await notePass(root, tip, reviewer)
  say(`${ref} at ${tip.slice(0, 10)}: PASS by ${reviewer}`)
}

export async function main(): Promise<void> {
  const [command, ref, ...extra] = process.argv.slice(2)
  if (command !== "add" || ref === undefined || extra.length > 0) fail(USAGE)
  await add(await repositoryRoot(), ref)
}

if (import.meta.main) await script(main)
