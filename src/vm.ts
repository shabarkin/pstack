import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { z } from "zod"
import { OVER_BUDGET, overBudget } from "./budget"
import { card } from "./card-job"
import { type Boat, boatOf, type Config, loadConfig, VM_NAME } from "./config"
import { type Keeper, keep } from "./forward"
import { health } from "./health"
import {
  admission,
  appendJob,
  DEFAULT_TTL_SECONDS,
  GATE_EXIT,
  heldBy,
  isApart,
  type JobLine,
  type Kinds,
  logOf,
  MACHINERY_RECHECK_SECONDS,
  MACHINERY_TTL_SECONDS,
  NO_KINDS,
  nextCheck,
  pauseOf,
  readJobs,
  readLimits,
  snapshotMade,
  spendOf,
  spends,
  spent,
  ttlSeconds,
} from "./jobs"
import { jobHere } from "./local"
import { masked } from "./mask"
import { busy, giveBack, heldOn, nextPoolNames, own, pool, poolOf, take } from "./pool"
import { type Item, itemLine, items, JOB_NEEDS, vmItems } from "./readiness"
import { ancestor, hold, leadDir, repositoryRoot, START_LOCK } from "./repo"
import { type Host, hostsOf, signInOf } from "./sign-in"
import { type Env, fail, git, run, runNow, say, script, step } from "./step"
import { cost, ps, snapshot, stopAll } from "./vm-ops"

export const JOB_IN = "/home/user/job/in"
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u
const SHELL_NAMES =
  `HOME PATH IFS ENV BASH_ENV SHELLOPTS BASHOPTS CDPATH UID EUID PPID PWD OLDPWD _ RANDOM SRANDOM
SECONDS EPOCHSECONDS EPOCHREALTIME LINENO SHLVL BASHPID BASH_SUBSHELL BASH_COMMAND BASH_ALIASES
BASH_CMDS BASH_ARGC BASH_ARGV BASH_LINENO BASH_SOURCE FUNCNAME PIPESTATUS GROUPS DIRSTACK HISTCMD
OPTIND TMPDIR`.split(/\s+/u)
const FILE_NAME = /^[A-Za-z0-9][\w.#-]*$/u
// why: `boat ai push --help` names these as read from boat's environment and pushed to a VM.
const PROVIDER_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "LLMGATEWAY_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "OPENCODE_API_KEY",
  "GEMINI_API_KEY",
])
// why: the variables vm-card.sh gives a host's turn from its credentials, which no --secret gives a whole job.
const CREDENTIAL_NAMES = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "AGY_LLM_GATEWAY_URL",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
])
const PAUSE_MS = 60 * 60_000

export interface Credential {
  readonly host: "claude" | "codex" | "agy"
  readonly file: string
  readonly value: string
}

export const usage = [
  "usage: vm job <name> <commit> [--type <size>] [--ttl <seconds>] [--also <commit>]... [--file <path>]... [--secret <NAME>]... [--out <folder>] [--sign-in [<hosts>]] [--over-budget] -- <command>...",
  "       vm card <id> [--base <ref>] [--effort <level>] [--builder <host>/<model>] [--ttl <seconds>] [--over-budget]",
  "       vm pool up <n> [--type <size>] [--over-budget] | pool down",
  "       vm ps [--json] | cost [--json] | health [--json] | stop-all",
  "       vm snapshot",
  "       vm delete <prefix>...",
].join("\n")

export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

const encoder = new TextEncoder()

const runnerNames = (boat: Boat | undefined): ReadonlySet<string> =>
  new Set([
    ...SHELL_NAMES,
    ...(boat === undefined
      ? ["PSTACK_JOB", "PSTACK_OUT"]
      : [
          boat.results,
          ...[...boat.prelude.matchAll(/\b([A-Za-z_]\w*)=/gu)].map((match) => match[1] ?? ""),
        ]),
  ])

export const boatEnv = (): Env =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !PROVIDER_KEYS.has(name)))

export async function boat(args: readonly string[], stdin?: Uint8Array): Promise<string> {
  return step(`boat ${args.slice(0, 2).join(" ")}`, ["boat", ...args], {
    cwd: process.cwd(),
    env: boatEnv(),
    quiet: true,
    ...(stdin === undefined ? {} : { stdin }),
  })
}

export function frames(output: string): readonly Record<string, unknown>[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>]
      } catch {
        return []
      }
    })
}

export const shLine = (body: string, args: readonly string[] = []): string =>
  ["bash", "-c", quote(body), "job", ...args.map(quote)].join(" ")

export async function sh(
  vm: string,
  body: string,
  args: readonly string[] = [],
  stdin?: Uint8Array,
): Promise<string> {
  return boat(["ssh", vm, "--", shLine(body, args)], stdin)
}

export type Listed = { readonly id: string; readonly name?: string; readonly state?: string }

export const live = (vm: Listed): boolean => vm.state !== "stopped"

export async function listed(which: readonly string[] = ["--all"]): Promise<readonly Listed[]> {
  const all: unknown = JSON.parse(await boat(["list", ...which, "--json"]))
  return Array.isArray(all)
    ? (all as Listed[])
    : ((all as { sandboxes?: Listed[] }).sandboxes ?? [])
}

export async function vmNamed(name: string): Promise<string | undefined> {
  return (await listed()).find((vm) => vm.name === name)?.id
}

const saved = z.looseObject({ name: z.string(), status: z.string().optional() })
// why: `boat snapshots --all --json` lists saved snapshots under `named`; its `snapshots` are filesystem ones, unnamed.
const savedPage = z.looseObject({ named: z.array(z.unknown()) })

export async function savedSnapshot(name: string): Promise<string | undefined> {
  const out = await boat(["snapshots", "--all", "--json"])
  const all: unknown = (() => {
    try {
      return JSON.parse(out)
    } catch {
      return fail(`boat snapshots --all --json printed no JSON: ${out.slice(0, 200)}`)
    }
  })()
  const entries = savedPage.safeParse(all).data?.named ?? []
  const found = entries
    .flatMap((entry) => saved.safeParse(entry).data ?? [])
    .find((entry) => entry.name === name)
  return found === undefined ? undefined : (found.status ?? "of no state")
}

const visible = z.looseObject({
  visibility: z.string().nullish(),
  sandbox: z.looseObject({ visibility: z.string().nullish() }).nullish(),
})

export async function create(
  config: Boat,
  name: string,
  type: string,
  from?: string,
  ttl = DEFAULT_TTL_SECONDS,
  label?: string,
): Promise<string> {
  const out = await boat([
    "new",
    ...(from === undefined ? [] : ["--from", from, "--no-snapshots"]),
    ...(config.environment === undefined ? [] : ["--environment", config.environment]),
    "--no-env",
    "--name",
    name,
    "--ttl",
    String(ttl),
    "--type",
    type,
    ...(label === undefined ? [] : ["--label", label]),
    "--json",
  ])
  const ready = frames(out).find((frame) => frame.event === "ready")
  if (typeof ready?.id !== "string") fail(`boat new printed no ready VM for ${name}`)
  const infos = frames(await boat(["info", ready.id, "--json"])).map(
    (frame) => visible.safeParse(frame).data,
  )
  if (!infos.some((info) => (info?.sandbox?.visibility ?? info?.visibility) === "shared")) {
    return ready.id
  }
  await boat(["delete", ready.id, "--yes"])
  fail(
    `boat made ${name} shared, its org's default visibility; deleted unused. Set that default to private: boat org default-visibility private`,
  )
}

export async function remove(vm: string): Promise<void> {
  const cost = frames(await boat(["usage", vm, "--json"]).catch(() => ""))[0]
  const dollars = cost?.dollars ?? cost?.cost
  if (typeof dollars === "number") say(`${vm} cost $${dollars.toFixed(3)} of VM time`)
  await boat(["delete", vm, "--yes"])
}

export const deleteVmNamedExactly = (name: string): Promise<readonly string[]> =>
  deleteVms((each) => each === name)

export async function deleteVms(match: (name: string) => boolean): Promise<readonly string[]> {
  const ids = (await listed())
    .filter((vm) => vm.name !== undefined && match(vm.name))
    .map((vm) => vm.id)
  const kept: string[] = []
  for (const id of ids) await remove(id).catch(() => kept.push(id))
  if (kept.length > 0) fail(`not deleted: ${kept.join(", ")}; each ends with its time to live`)
  return ids
}

export const probe = (label: string, vm: string, command: string) =>
  run(label, ["boat", "ssh", vm, "--", command], {
    cwd: process.cwd(),
    env: boatEnv(),
    quiet: true,
  })

async function jobPid(vm: string): Promise<string | undefined> {
  const ran = await probe("job pid", vm, "cat ~/job/pid")
  const pid = ran.stdout.trim()
  return ran.code === 0 && /^\d+$/u.test(pid) ? pid : undefined
}

async function codeIn(
  root: string,
  config: Boat,
  vm: string,
  commit: string,
  branch?: string,
  also: readonly string[] = [],
): Promise<void> {
  const held = (
    await sh(vm, 'git -C "$HOME/$1" for-each-ref --format="%(objectname)"', [config.checkout])
  )
    .split("\n")
    .filter((sha) => /^[0-9a-f]{40}$/u.test(sha))
  const known = []
  for (const sha of new Set(held)) {
    const ran = await run("known", ["git", "cat-file", "-e", `${sha}^{commit}`], {
      cwd: root,
      quiet: true,
    })
    if (ran.code === 0) known.push(sha)
  }
  const missing = []
  for (const wanted of new Set([commit, ...also])) {
    if (!(await Promise.all(known.map((sha) => ancestor(root, wanted, sha)))).some(Boolean)) {
      missing.push(wanted)
    }
  }
  let bundle = new Uint8Array()
  if (missing.length > 0) {
    const dir = mkdtempSync(join(tmpdir(), "vm-job-"))
    const refs = missing.map((_, index) => `refs/vm/${process.pid}-${index}`)
    try {
      for (const [index, ref] of refs.entries()) {
        await git(root, ["update-ref", ref, missing[index] ?? commit])
      }
      const file = join(dir, "in.bundle")
      await git(root, ["bundle", "create", "-q", file, ...refs, ...known.map((sha) => `^${sha}`)])
      bundle = readFileSync(file)
    } finally {
      for (const ref of refs) await git(root, ["update-ref", "-d", ref])
      rmSync(dir, { recursive: true, force: true })
    }
  }
  say(`code in: ${commit.slice(0, 10)}, ${(bundle.length / 1e6).toFixed(1)} MB`)
  await sh(
    vm,
    `set -e
cd "$HOME/$3"
b=$(mktemp)
cat > "$b"
if [ -s "$b" ]; then git fetch -q "$b" "+refs/vm/*:refs/vm/*"; fi
rm -f "$b"
if [ -n "$2" ]; then git checkout -q --force -B "$2" "$1"; else git checkout -q --force --detach "$1"; fi
git clean -ffdxq -e node_modules`,
    [commit, branch ?? "", config.checkout],
    bundle,
  )
}

const SECRETS = `exec 3< "$HOME/job/secrets" || exit 1
rm -f "$HOME/job/secrets"
set -- "$(cat <&3)"
exec 3<&-
test -n "$1" && eval "$1" || { echo "== the job's secrets did not load: its command does not run"; exit 1; }
set --
`

const CREDENTIALS_IN = `umask 077 && mkdir -p "$HOME/job" && rm -f "$HOME/job/secrets" && while read -r path data; do mkdir -p "$(dirname "$HOME/job/$path")" && printf %s "$data" | base64 -d > "$HOME/job/$path" || exit 1; done`

async function credentialsIn(
  vm: string,
  secrets: Readonly<Record<string, string>>,
  credentials: readonly Credential[],
): Promise<void> {
  const exports = Object.entries(secrets).map(
    ([name, value]) => `export ${name}=${quote(value)} || exit 1\n`,
  )
  const files = [
    ...(exports.length === 0 ? [] : [{ path: "secrets", text: exports.join("") }]),
    ...credentials.map((each) => ({ path: `${each.host}/${each.file}`, text: each.value })),
  ]
  if (files.length === 0) return
  const lines = files.map((file) => `${file.path} ${Buffer.from(file.text).toString("base64")}\n`)
  await sh(vm, CREDENTIALS_IN, [], encoder.encode(lines.join("")))
  const named = [...Object.keys(secrets), ...credentials.map((each) => `${each.host}/${each.file}`)]
  say(`credentials in: ${named.join(", ")}`)
}

// why: a VM left alive keeps only what brings its work home, never a credential, a transcript or a process's log.
const LEAVE = `rm -rf "$HOME"/.ascii/processes/*
cd "$HOME/job" 2>/dev/null || exit 0
find . -mindepth 1 -maxdepth 1 ! -name start ! -name pid ! -name exit ! -name out ! -name run.sh -exec rm -rf {} +`

async function leave(vm: string): Promise<void> {
  await sh(vm, LEAVE).catch((error: unknown) =>
    say(
      `${vm}: its credentials and logs may remain: ${error instanceof Error ? error.message : String(error)}`,
    ),
  )
}

const results = (config: Boat): string => `export ${config.results}="$HOME/job/out"
mkdir -p "$${config.results}"
`

export const VM_PATH = '"$HOME/.local/bin:$HOME/.bun/bin:$PATH"'

const runner = (config: Boat, command: readonly string[], head = ""): string => `#!/bin/bash
export PATH=${VM_PATH} TMPDIR="$HOME/job/tmp"
mkdir -p "$TMPDIR"
${head}cd "$HOME/"${quote(config.checkout)} || exit 1
echo "== $(date -u +%FT%TZ) $(git rev-parse --short HEAD) on $(hostname), $(nproc) CPUs"
${config.prelude}
exec ${command.map(quote).join(" ")}
`

const GO = `bash "$HOME/job/run.sh"
code=$?
echo "$code" > "$HOME/job/exit"
exit "$code"
`

export async function start(vm: string, text: string): Promise<string> {
  await sh(
    vm,
    'mkdir -p "$HOME/job" && cat > "$HOME/job/run.sh" && chmod +x "$HOME/job/run.sh" && printf %s "$1" > "$HOME/job/go.sh"',
    [GO],
    encoder.encode(text),
  )
  const out = await boat(["exec", vm, "--detach", "--json", "--", "bash", "/home/user/job/go.sh"])
  const started = frames(out)[0] ?? {}
  const pid = String(started.pid ?? started.processId ?? /processes\/(\d+)\./u.exec(out)?.[1] ?? "")
  if (!/^\d+$/u.test(pid)) fail(`boat exec --detach printed no pid on ${vm}: ${out.slice(0, 200)}`)
  await sh(vm, 'echo "$1" > "$HOME/job/pid"', [pid])
  return pid
}

const outputOf = (got: readonly Record<string, unknown>[]): string =>
  got
    .filter((frame) => frame.type === "stdout" || frame.type === "stderr")
    .map((frame) => String(frame.data ?? ""))
    .join("")

export async function attach(
  vm: string,
  pid: string,
  log: string,
  secrets: readonly string[] = [],
): Promise<{ readonly code: number | undefined; readonly output: string }> {
  say(`follow it: boat exec ${vm} --attach ${pid}`)
  mkdirSync(dirname(log), { recursive: true })
  let output = ""
  for (let tries = 1; tries <= 3; tries += 1) {
    writeFileSync(log, "")
    let pending = ""
    let held = ""
    const ran = await run(`attach ${vm}`, ["boat", "exec", vm, "--attach", pid, "--json"], {
      cwd: process.cwd(),
      env: boatEnv(),
      quiet: true,
      onStdout: (text) => {
        const lines = `${pending}${text}`.split("\n")
        pending = lines.pop() ?? ""
        const arrived = masked(`${held}${outputOf(frames(lines.join("\n")))}`, secrets)
        held = arrived.pending
        appendFileSync(log, arrived.shown)
      },
    })
    const got = frames(ran.stdout)
    const whole = masked(outputOf(got), secrets)
    const text = `${whole.shown}${whole.pending}`
    writeFileSync(log, text)
    output = text
    const exit = got.find((frame) => frame.type === "exit")
    const code =
      typeof exit?.exitCode === "number"
        ? exit.exitCode
        : exit?.status === "exited"
          ? await savedExit(vm)
          : undefined
    if (code !== undefined) {
      const after = text === "" || text.endsWith("\n") ? "" : "\n"
      appendFileSync(log, `${after}== exit ${code}\n`)
      return { code, output }
    }
    say(
      `attach ${vm} ended without the job's exit (try ${tries}): ${ran.stderr.trim().slice(0, 200)}`,
    )
  }
  return { code: undefined, output }
}

async function savedExit(vm: string): Promise<number | undefined> {
  const ran = await probe("job exit", vm, "cat ~/job/exit")
  const code = Number.parseInt(ran.stdout.trim(), 10)
  return ran.code === 0 && Number.isInteger(code) ? code : undefined
}

export function refuse(...reasons: readonly string[]): never {
  for (const reason of reasons) console.error(`REFUSED: ${reason}`)
  process.exit(GATE_EXIT)
}

const gaps = (found: readonly Item[]): readonly string[] =>
  found.filter((each) => !each.ok).map(itemLine)

export async function pause(root: string, dir: string, resets?: Date): Promise<void> {
  const release = await hold(root, START_LOCK, true, 250)
  try {
    const now = new Date()
    const next = resets !== undefined && resets > now ? resets : new Date(now.getTime() + PAUSE_MS)
    const until = new Date(Math.max(next.getTime(), pauseOf(dir)?.getTime() ?? 0))
    const path = join(dir, "pause-until")
    writeFileSync(`${path}.part`, `${until.toISOString()}\n`)
    renameSync(`${path}.part`, path)
    say(`jobs that run a model paused until ${until.toISOString()}`)
  } finally {
    release()
  }
}

export function endOnSignal(end: (code: number) => void, before = () => {}): () => void {
  const onSignal = () => {
    before()
    end(130)
    process.exit(130)
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.prependListener(signal, onSignal)
  return () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, onSignal)
  }
}

const deleteOnSignal = (vm: string, end: (code: number) => void): (() => void) =>
  endOnSignal(end, () => {
    say(`interrupted: deleting ${vm}`)
    runNow(`delete ${vm}`, ["boat", "delete", vm, "--yes"], {
      cwd: process.cwd(),
      env: boatEnv(),
    })
  })

export async function job(
  root: string,
  config: Boat,
  kinds: Kinds,
  name: string,
  commit: string,
  type: string,
  command: readonly string[],
  options: {
    readonly branch?: string
    readonly also?: readonly string[]
    readonly prepare?: (vm: string) => Promise<void>
    readonly head?: string
    readonly after?: (vm: string, code: number) => Promise<void>
    readonly card?: string
    readonly builder?: string
    readonly claim?: () => Promise<void>
    readonly ttl?: number
    readonly secrets?: Readonly<Record<string, string>>
    readonly credentials?: readonly Credential[]
    readonly hosts?: readonly Host[]
    readonly pool?: boolean
  } = {},
): Promise<number> {
  if (!VM_NAME.test(name)) fail(`a VM name is lowercase letters, digits and '-': ${name}`)
  const needed = gaps(await items(root, "boat", config, JOB_NEEDS))
  if (needed.length > 0) refuse(...needed)
  const hosts = options.hosts
  const ttl = ttlSeconds(options.ttl, options.pool ? MACHINERY_TTL_SECONDS : DEFAULT_TTL_SECONDS)
  const signIn = hosts === undefined ? undefined : await signInOf(root, hosts, options.builder, ttl)
  const placing = signIn?.placing
  const dir = await leadDir(root)
  const log = logOf(dir, name)
  const secrets = options.secrets ?? {}
  const credentials = [...(options.credentials ?? []), ...(placing?.credentials ?? [])]
  const values = [
    ...Object.values(secrets),
    ...credentials.map((each) => each.value),
    ...(signIn?.values ?? []),
  ]
  const head = `${Object.keys(secrets).length > 0 ? SECRETS : ""}${options.head ?? ""}`
  const line = (event: JobLine["event"], more: Partial<JobLine> = {}): JobLine => ({
    at: new Date().toISOString(),
    event,
    job: name,
    ...(options.card === undefined ? {} : { card: options.card }),
    type,
    ...(options.builder === undefined ? {} : { builder: options.builder }),
    pid: process.pid,
    ttl,
    ...more,
  })
  let vm: string | undefined
  let pid: string | undefined
  let on: string | undefined
  let made = true
  let resumed = false
  let waited = false
  for (;;) {
    const release = await hold(root, START_LOCK, true, 250)
    let wait: string | undefined
    try {
      const lines = readJobs(dir)
      const holder = heldBy(lines, name, process.pid)
      if (holder !== undefined) refuse(`${name} is held by vm ${holder}, another starter`)
      const all = await listed()
      const holds = own(lines, name)
      vm = all.find((listedVm) => listedVm.name === (holds ?? name))?.id
      pid = vm === undefined ? undefined : await jobPid(vm)
      on = pid === undefined ? undefined : holds
      made = pid === undefined
      const ended = lines.filter((each) => each.job === name && each.event === "end").at(-1)
      resumed = pid !== undefined && ended?.kept === true && ended.vm === vm
      const others = all.flatMap((other) =>
        other.name === undefined || other.name === name || !live(other) ? [] : [other.name],
      )
      if (pid === undefined) {
        if (signIn !== undefined && placing === undefined) {
          const held = await vmItems(root, config.snapshot, options.builder, signIn.tools)
          refuse(itemLine(signIn.item), ...gaps(held))
        }
        const gate = admission(dir, kinds, name, others, process.pid)
        if (gate.refused !== undefined) refuse(gate.refused)
        wait = gate.wait
        const snapshot = snapshotMade(dir, config.snapshot)?.at
        const took =
          wait === undefined && options.pool ? take(config, lines, all, type, snapshot) : undefined
        if (took !== undefined) {
          on = took.name
          vm = took.id
          made = false
        } else if (wait === undefined && options.pool) {
          const limits = readLimits(dir)
          const cap = Math.min(limits.poolMax, limits.maxMachineVms)
          const slot =
            cap > 0 ? nextPoolNames(config, lines, all, type, snapshot, cap)[0] : undefined
          const hasBusy = busy(config, lines, type)
          if (slot !== undefined) {
            const over = await overBudget(dir)
            if (over === undefined) on = slot
            else if (hasBusy) wait = `each VM of ${poolOf(config, type)} runs a job`
            else refuse(over)
          } else if (hasBusy) {
            wait = `each VM of ${poolOf(config, type)} runs a job`
          }
        }
        const over =
          wait === undefined && made && on === undefined ? await overBudget(dir) : undefined
        if (over !== undefined) refuse(over)
      }
      if (wait === undefined) {
        if (made) {
          const lacking = gaps(await vmItems(root, config.snapshot, options.builder, signIn?.tools))
          if (lacking.length > 0) refuse(...lacking)
        }
        await options.claim?.()
        appendJob(dir, line("start", { ...(on === undefined ? {} : { on }), made }))
      }
    } finally {
      release()
    }
    if (wait === undefined) break
    if (!waited)
      say(`${name}: waiting, ${wait}; checking again within ${MACHINERY_RECHECK_SECONDS} s`)
    waited = true
    await nextCheck(dir)
  }
  let code: number | undefined
  let output = ""
  let kept = false
  let freed = false
  let ended = false
  const end = (exit: number): void => {
    if (ended) return
    ended = true
    appendJob(
      dir,
      line("end", {
        exit,
        ...spent(output),
        ...(kept ? { kept } : {}),
        ...(vm === undefined ? {} : { vm }),
        ...(on === undefined ? {} : { on }),
        ...(freed ? { freed } : {}),
      }),
    )
  }
  let forget = () => {}
  let keeper: Keeper | undefined
  try {
    if (vm !== undefined && pid !== undefined) {
      say(`${name}: ${resumed ? "finishing the job kept" : "attaching again"} on ${vm}`)
      if (!resumed && signIn?.forward !== undefined) keeper = await keep(vm, signIn.forward)
    } else {
      if (made && vm !== undefined) {
        say(`${name}: deleting a leftover VM ${vm}`)
        await boat(["delete", vm, "--yes"])
      }
      vm =
        made || vm === undefined ? await create(config, on ?? name, type, config.snapshot, ttl) : vm
      const using = vm
      forget = deleteOnSignal(using, end)
      try {
        if (!made) await boat(["extend", using, "--ttl", String(ttl)])
        say(`${name}: VM ${using} (${type})${on === undefined ? "" : `, ${on} of the pool`}`)
        await codeIn(root, config, using, commit, options.branch, options.also)
        await credentialsIn(using, secrets, credentials)
        if (placing?.join !== undefined) {
          if (signIn?.forward !== undefined) keeper = await keep(using, signIn.forward)
          const { body, args, input } = placing.join(name)
          await sh(using, body, args, encoder.encode(input))
          say(`${using}: signed in to ${signIn?.url} as ${name}`)
        }
        await options.prepare?.(using)
        pid = await start(using, runner(config, command, head))
      } catch (error) {
        await keeper?.stop()
        await removeOrLeave(name, using, log)
        throw error
      }
    }
    const saved = resumed ? await savedExit(vm) : undefined
    const attached =
      saved === undefined
        ? await Promise.race([attach(vm, pid, log, values), ...(keeper ? [keeper.failed] : [])])
        : { code: saved, output: existsSync(log) ? readFileSync(log, "utf8") : "" }
    await keeper?.stop()
    code = attached.code
    output = attached.output
    if (code === undefined) {
      fail(`lost the job on ${vm}; run the same command again to attach to it (log: ${log})`)
    }
    say(`${name}: exit ${code} (log: ${log})`)
    try {
      await options.after?.(vm, code)
    } catch (error) {
      kept = true
      await leave(vm)
      say(`${name}: kept ${vm} with its work; run the same command again to finish (log: ${log})`)
      throw error
    }
    if (on !== undefined) freed = await giveBack(config, dir, vm, on, pid)
    if (freed) return code
    await removeOrLeave(name, vm, log)
    return code
  } finally {
    forget()
    await keeper?.stop()
    try {
      if (code === 75 && spends(kinds, name)) await pause(root, dir, spendOf(output).resets)
    } finally {
      end(code ?? 1)
    }
  }
}

async function removeOrLeave(name: string, vm: string, log: string): Promise<void> {
  try {
    await remove(vm)
  } catch {
    await leave(vm)
    say(
      `${name}: ${vm} was not deleted; its time to live ends it (boat delete ${vm} --yes; log: ${log})`,
    )
  }
}

async function filesIn(vm: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const bytes = readFileSync(file)
    say(`file in: ${basename(file)}, ${(bytes.length / 1e6).toFixed(1)} MB`)
    await sh(
      vm,
      'mkdir -p "$HOME/job/in" && cat > "$HOME/job/in/$1" && chmod 755 "$HOME/job/in/$1"',
      [basename(file)],
      bytes,
    )
  }
}

async function resultsOut(vm: string, folder: string): Promise<void> {
  const listed = await sh(
    vm,
    `set -euo pipefail
cd "$HOME/job/out" 2>/dev/null || exit 0
for f in *; do
  if [ -L "$f" ]; then echo "a link in the job's results: $f" >&2; exit 1; fi
  if [ -f "$f" ]; then printf '%s\\t' "$f"; base64 < "$f" | tr -d '\\n'; echo; fi
done`,
  )
  const files = listed.split("\n").filter((line) => line !== "")
  const part = `${folder}.part`
  rmSync(part, { recursive: true, force: true })
  mkdirSync(part, { recursive: true })
  try {
    for (const line of files) {
      const [name = "", data = ""] = line.split("\t")
      if (!FILE_NAME.test(name)) fail(`the job's results hold a file of no allowed name: ${name}`)
      writeFileSync(join(part, name), Buffer.from(data, "base64"))
    }
  } catch (error) {
    rmSync(part, { recursive: true, force: true })
    throw error
  }
  rmSync(folder, { recursive: true, force: true })
  renameSync(part, folder)
  say(`${files.length} result files home in ${folder}`)
}

export function ttlOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!/^[1-9]\d*$/u.test(value)) fail(`--ttl is whole seconds, not ${value}`)
  return Number(value)
}

export async function cli(config: Config): Promise<void> {
  const [command, ...given] = process.argv.slice(2)
  const cut = given.indexOf("--")
  const args = given.filter((arg, at) => arg !== "--over-budget" || (cut >= 0 && at > cut))
  if (args.length < given.length) process.env[OVER_BUDGET] = "1"
  const root = await repositoryRoot()
  const json = args.length === 1 && args[0] === "--json"
  if (command === "card") process.exit(await card(root, config, args))
  if (command === "health" && (args.length === 0 || json))
    process.exit(await health(root, config, json))
  const boatConfig = config.runners.boat
  const kinds = config.jobs ?? NO_KINDS
  if (command === "snapshot" && args.length === 0) return snapshot(root, boatOf(config))
  if (command === "delete" && args.length > 0) {
    if (boatConfig === undefined) return say("no runners.boat: no VM to delete")
    const held = heldOn(readJobs(await leadDir(root)))
    const named = (name: string) =>
      [name, held.get(name) ?? name].some((each) => args.some((at) => each.startsWith(at)))
    for (const id of await deleteVms(named)) say(`deleted ${id}`)
    return
  }
  if (command === "ps" && (args.length === 0 || json)) return ps(root, config, json)
  if (command === "stop-all" && args.length === 0)
    return stopAll(root, kinds, boatConfig !== undefined)
  if (command === "cost" && (args.length === 0 || json))
    return cost(root, json, boatConfig !== undefined)
  if (command === "pool") return pool(root, boatOf(config), args)
  if (command !== "job") fail(usage)
  const split = args.indexOf("--")
  const rest = split < 0 ? [] : args.slice(split + 1)
  const flags = (split < 0 ? args : args.slice(0, split)).map((arg, at, all) =>
    arg === "--sign-in" && (all[at + 1] ?? "-").startsWith("-") ? "--sign-in=claude" : arg,
  )
  const parsed = (() => {
    try {
      return parseArgs({
        args: flags,
        allowPositionals: true,
        options: {
          type: { type: "string", default: "default" },
          ttl: { type: "string" },
          file: { type: "string", multiple: true, default: [] },
          secret: { type: "string", multiple: true, default: [] },
          out: { type: "string" },
          "sign-in": { type: "string" },
          also: { type: "string", multiple: true, default: [] },
        },
      })
    } catch {
      return fail(usage)
    }
  })()
  const [name, ref, ...extra] = parsed.positionals
  if (name === undefined || ref === undefined || extra.length > 0 || rest.length === 0) fail(usage)
  if (!VM_NAME.test(name)) fail(`a VM name is lowercase letters, digits and '-': ${name}`)
  const { type, file: files, secret: names } = parsed.values
  const signIn = parsed.values["sign-in"]
  const hosts = signIn === undefined ? undefined : hostsOf(signIn)
  const taken = files.map((file) => basename(file))
  for (const [index, file] of files.entries()) {
    if (!existsSync(file) || !statSync(file).isFile()) fail(`--file ${file}: no such file`)
    if (!FILE_NAME.test(taken[index] ?? "") || taken.indexOf(taken[index] ?? "") !== index) {
      fail(`--file ${file}: its name is no file's a job takes in, or another's`)
    }
  }
  const reserved = runnerNames(boatConfig)
  const secrets = Object.fromEntries(
    names.map((secret) => {
      const value = process.env[secret]
      if (!SECRET_NAME.test(secret)) fail(`--secret ${secret}: no variable's name`)
      if (reserved.has(secret)) fail(`--secret ${secret}: a name the job's runner sets or needs`)
      if (CREDENTIAL_NAMES.has(secret)) fail(`--secret ${secret}: a name a host's credential sets`)
      if (value === undefined || value === "") fail(`--secret ${secret}: this environment has none`)
      return [secret, value]
    }),
  )
  const out = parsed.values.out === undefined ? undefined : resolve(parsed.values.out)
  if (out !== undefined && existsSync(out) && readdirSync(out).length > 0) {
    fail(`--out ${out} holds files already: a job's results go to a folder of their own`)
  }
  const ttl = ttlOption(parsed.values.ttl)
  const commit = await git(root, ["rev-parse", "--verify", `${ref}^{commit}`])
  const also = await Promise.all(
    parsed.values.also.map((each) => git(root, ["rev-parse", "--verify", `${each}^{commit}`])),
  )
  if (boatConfig === undefined)
    process.exit(await jobHere(root, kinds, name, commit, rest, files, out))
  process.exit(
    await job(root, boatConfig, kinds, name, commit, type, rest, {
      ...(ttl === undefined ? {} : { ttl }),
      also,
      secrets,
      ...(hosts === undefined ? {} : { hosts }),
      pool: hosts === undefined && !spends(kinds, name) && !isApart(kinds, name),
      prepare: (vm) => filesIn(vm, files),
      ...(out === undefined ? {} : { head: results(boatConfig) }),
      ...(out === undefined ? {} : { after: (vm: string) => resultsOut(vm, out) }),
    }),
  )
}

export async function main(): Promise<void> {
  await script(async () => cli(loadConfig(await repositoryRoot())), 1)
}
