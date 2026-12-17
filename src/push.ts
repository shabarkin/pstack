import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { z } from "zod"

import { type Config, loadConfig } from "./config"
import { leadDir, repositoryRoot } from "./repo"
import { type Env, fail, git, run, say, step } from "./step"

export const REMOTE = "origin"
const PUSHES = "pushes.jsonl"
const USAGE = "usage: pstack push [[<object>]:<branch> | <branch>]... [--tag <name>]..."

const pushLine = z.object({
  at: z.string(),
  refs: z.array(
    z.object({ ref: z.string(), from: z.string().nullable(), to: z.string().nullable() }),
  ),
})
export type PushLine = z.infer<typeof pushLine>

export type Check = (root: string, tip: string, ref: string) => Promise<void>

export async function leakCheck(
  config: Config,
  root: string,
  tip: string,
  what: string,
  env: Env = process.env,
): Promise<void> {
  say(`leak check over what a push of ${what} sends`)
  const held = await git(root, ["for-each-ref", "--format=%(objectname)", `refs/remotes/${REMOTE}`])
  const revisions = [tip, "--not", ...new Set(held.split("\n").filter((sha) => sha.length > 0))]
  const ran = await run("leak check", config.leakCheck({ revisions }), {
    cwd: root,
    env,
    quiet: true,
  })
  console.log(`${ran.stdout}${ran.stderr}`.trimEnd())
  if (ran.code !== 0) fail(`the leak check of what ${what} sends: exit ${ran.code}`)
}

export const checkOf =
  (config: Config): Check =>
  (root, tip, what) =>
    leakCheck(config, root, tip, what)

export async function readPushes(root: string): Promise<readonly PushLine[]> {
  const file = join(await leadDir(root), PUSHES)
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  return text.split("\n").flatMap((line) => {
    try {
      const parsed = pushLine.safeParse(JSON.parse(line))
      return parsed.success ? [parsed.data] : []
    } catch {
      return []
    }
  })
}

async function onOrigin(root: string, refs: readonly string[]): Promise<Map<string, string>> {
  const listed = await git(root, ["ls-remote", REMOTE, ...refs])
  const held = new Map<string, string>()
  for (const line of listed.split("\n")) {
    const [sha, ref] = line.split("\t")
    if (sha !== undefined && ref !== undefined && refs.includes(ref)) held.set(ref, sha)
  }
  return held
}

export interface OwnerSaid {
  readonly quick?: { readonly reason: string }
}

export async function checkedPush(
  root: string,
  check: Check,
  branches: readonly string[],
  tags: readonly string[] = [],
  said: OwnerSaid = {},
): Promise<void> {
  await step(`fetch ${REMOTE}`, ["git", "fetch", "--quiet", REMOTE], { cwd: root })
  const sends = [
    ...branches.map((spec) => {
      const at = spec.lastIndexOf(":")
      const ref = `refs/heads/${spec.slice(at + 1)}`
      return { ref, from: at < 0 ? ref : spec.slice(0, at) }
    }),
    ...tags.map((name) => ({ ref: `refs/tags/${name}`, from: `refs/tags/${name}` })),
  ]
  const wanted = sends.map(({ ref }) => ref)
  const checked: { readonly ref: string; readonly to: string | null }[] = []
  for (const { ref, from } of sends) {
    const to = from === "" ? null : await git(root, ["rev-parse", "--verify", from])
    if (to !== null) {
      await check(root, await git(root, ["rev-parse", "--verify", `${to}^{commit}`]), ref)
    }
    checked.push({ ref, to })
  }
  const before = await onOrigin(root, wanted)
  await step(
    `push ${wanted.join(" ")} to ${REMOTE}`,
    [
      "git",
      "push",
      "--quiet",
      "--no-verify",
      "--atomic",
      REMOTE,
      ...checked.map(({ ref, to }) => `${to ?? ""}:${ref}`),
    ],
    { cwd: root },
  )
  const dir = await leadDir(root)
  mkdirSync(dir, { recursive: true })
  const refs = checked.map(({ ref, to }) => ({ ref, from: before.get(ref) ?? null, to }))
  appendFileSync(
    join(dir, PUSHES),
    `${JSON.stringify({ at: new Date().toISOString(), remote: REMOTE, refs, ...said })}\n`,
  )
}

export async function cli(check: Check): Promise<void> {
  const parsed = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: { tag: { type: "string", multiple: true, default: [] } },
      })
    } catch {
      return fail(USAGE)
    }
  })()
  if (parsed.positionals.length + parsed.values.tag.length === 0) fail(USAGE)
  await checkedPush(await repositoryRoot(), check, parsed.positionals, parsed.values.tag)
}

export async function main(): Promise<void> {
  await cli(checkOf(loadConfig(await repositoryRoot())))
}
