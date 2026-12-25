import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type Boat, boatOf, type Config, VM_NAME } from "./config"
import { CARD_RESULTS, sayKnown } from "./health"
import { PSTACK } from "./init"
import { logOf, NO_KINDS } from "./jobs"
import { onThisMachine } from "./local"
import { ancestor, branchTip, leadDir, sibling, worktrees } from "./repo"
import { notePass } from "./review-note"
import { HOSTS } from "./sign-in"
import { fail, git, run, say, step } from "./step"
import { type Credential, job, quote, refuse, sh, ttlOption, usage } from "./vm"

const REVIEWER = "claude/opus"
const BUILDER = /^(claude|codex|agy)\/[A-Za-z0-9][A-Za-z0-9._-]*$/u
const TURNS = join(import.meta.dir, "vm-card.sh")

interface Card {
  readonly id: string
  readonly base: string
  readonly main: string
  readonly effort: string
  readonly builder: string
  readonly claimed: string | undefined
}

async function codeOut(root: string, config: Boat, vm: string, branch: string): Promise<void> {
  const encoded = (
    await sh(
      vm,
      `set -euo pipefail
cd "$HOME/$2"
from=$(cat "$HOME/job/start")
count=$(git rev-list --count "$from..$1")
if [ "$count" -gt 0 ]; then git bundle create -q - "$1" "^$from" | base64 | tr -d '\\n'; fi`,
      [branch, config.checkout],
    )
  ).trim()
  if (encoded === "") {
    say(`${branch}: no new commits`)
    return
  }
  const dir = mkdtempSync(join(tmpdir(), "vm-out-"))
  try {
    const file = join(dir, "out.bundle")
    writeFileSync(file, Buffer.from(encoded, "base64"))
    const ref = `refs/vm/${branch.replaceAll("/", "-")}`
    await git(root, ["fetch", "-q", file, `+refs/heads/${branch}:${ref}`])
    const tip = await git(root, ["rev-parse", ref])
    const local = await branchTip(root, branch)
    if (local !== undefined && local !== tip && !(await ancestor(root, local, tip))) {
      fail(`${branch} here is not behind the VM's ${tip.slice(0, 10)}, kept at ${ref}`)
    }
    const checkout = (await worktrees(root)).find((tree) => tree.branch === branch)
    if (checkout === undefined) await git(root, ["branch", "-f", branch, tip])
    else await git(checkout.path, ["merge", "-q", "--ff-only", tip])
    await git(root, ["update-ref", "-d", ref])
    say(`${branch} home at ${tip.slice(0, 10)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function pstackIn(vm: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "vm-pstack-"))
  try {
    const file = join(dir, "pstack.tar")
    await step("pstack's skills", ["tar", "-cf", file, "-C", PSTACK, "skills", "LEDGER.md"], {
      cwd: dir,
      quiet: true,
      // why: macOS's tar adds a ._ file for each file with extended attributes unless this is set
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    })
    await sh(
      vm,
      'mkdir -p "$HOME/job/pstack" && tar -xf - -C "$HOME/job/pstack"',
      [],
      readFileSync(file),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function claim(
  root: string,
  branch: string,
  base: string,
  claimed: string | undefined,
): Promise<void> {
  const ref = `refs/heads/${branch}`
  if ((await git(root, ["ls-remote", "origin", ref])) !== "") {
    refuse(`origin holds ${branch}: the card is built elsewhere`)
  }
  if (claimed !== undefined) return
  const made = await run(`claim ${branch}`, ["git", "update-ref", ref, base, ""], {
    cwd: root,
    quiet: true,
  })
  if (made.code !== 0) refuse(`${branch} was claimed by another starter`)
  say(`claimed ${branch} at ${base.slice(0, 10)}`)
}

const turnsEnv = (config: Config): Readonly<Record<string, string>> => ({
  PSTACK_CHECKS: config.card.checks.join("\n"),
  PSTACK_RULES: config.card.rules,
})

function onBoat(
  root: string,
  config: Config,
  card: Card,
  ttl: number | undefined,
  credentials: readonly Credential[],
) {
  const boat = boatOf(config)
  const { id, base, main, effort, builder, claimed } = card
  const branch = `card/${id}`
  const tip = claimed ?? base
  const head = Object.entries(turnsEnv(config))
    .map(([name, value]) => `export ${name}=${quote(value)}\n`)
    .join("")
  return job(
    root,
    boat,
    config.jobs ?? NO_KINDS,
    `card-${id}`,
    tip,
    "default",
    ["bash", "/home/user/job/card.sh", id, base, main, effort, builder],
    {
      branch,
      also: [base, main],
      card: id,
      builder,
      head,
      credentials,
      hosts: HOSTS.filter((host) => host === "claude" || host === builder.split("/")[0]),
      ...(ttl === undefined ? {} : { ttl }),
      claim: () => claim(root, branch, base, claimed),
      prepare: async (vm) => {
        await sh(
          vm,
          'cat > "$HOME/job/card.sh" && echo "$1" > "$HOME/job/start"',
          [tip],
          readFileSync(TURNS),
        )
        await pstackIn(vm)
      },
      after: (vm) => codeOut(root, boat, vm, branch),
    },
  )
}

function here(root: string, config: Config, card: Card): Promise<number> {
  const { id, base, main, effort, builder, claimed } = card
  const name = `card-${id}`
  const branch = `card/${id}`
  return onThisMachine(root, config.jobs ?? NO_KINDS, name, {
    more: { card: id, builder },
    claim: () => claim(root, branch, base, claimed),
    open: async (dir) => {
      const tree =
        (await worktrees(root)).find((each) => each.branch === branch)?.path ??
        (await sibling(root, id))
      if (!existsSync(tree)) await git(root, ["worktree", "add", "--quiet", tree, branch])
      const folder = join(dir, "jobs", name)
      rmSync(folder, { recursive: true, force: true })
      mkdirSync(folder, { recursive: true })
      say(`${name}: in ${tree}, its files in ${folder}`)
      return {
        cwd: tree,
        command: ["bash", TURNS, id, base, main, effort, builder],
        env: { ...process.env, ...turnsEnv(config), PSTACK_JOB: folder },
      }
    },
  })
}

export async function card(
  root: string,
  config: Config,
  args: readonly string[],
  credentials: readonly Credential[] = [],
): Promise<number> {
  const [id, ...rest] = args
  const option = (flag: string): string | undefined => {
    const at = rest.indexOf(flag)
    return at < 0 ? undefined : rest[at + 1]
  }
  if (id === undefined || !VM_NAME.test(`card-${id}`)) fail(usage)
  const effort = option("--effort") ?? "high"
  const builder = option("--builder") ?? "claude/opus"
  if (!BUILDER.test(builder)) {
    fail(`a card's builder is claude/<model>, codex/<model> or agy/<model>, not ${builder}`)
  }
  const ttl = ttlOption(option("--ttl"))
  const branch = `card/${id}`
  const main = await git(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"])
  const claimed = await branchTip(root, branch)
  const given = option("--base")
  const base =
    given === undefined ? main : await git(root, ["rev-parse", "--verify", `${given}^{commit}`])
  const turns: Card = { id, base, main, effort, builder, claimed }
  const code =
    config.card.runner === "local"
      ? await here(root, config, turns)
      : await onBoat(root, config, turns, ttl, credentials)
  if (code === 0) await notePass(root, branch, REVIEWER)
  if (!CARD_RESULTS.has(code)) {
    sayKnown(root, config.knownFailures, logOf(await leadDir(root), `card-${id}`))
  }
  return code
}
