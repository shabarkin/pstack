import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import {
  admission,
  appendJob,
  heldBy,
  type JobLine,
  type Kinds,
  logOf,
  MACHINERY_RECHECK_SECONDS,
  nextCheck,
  readJobs,
  spendOf,
  spends,
  spent,
} from "./jobs"
import { hold, leadDir, START_LOCK } from "./repo"
import { type Env, git, run, say } from "./step"
import { endOnSignal, pause, refuse } from "./vm"

export const LOCAL_IN = "../in"

export interface Opened {
  readonly cwd: string
  readonly command: readonly string[]
  readonly env: Env
  readonly close?: () => Promise<void>
}

interface Local {
  readonly more?: Partial<JobLine>
  readonly claim?: () => Promise<void>
  readonly open: (dir: string) => Promise<Opened>
}

export async function onThisMachine(
  root: string,
  kinds: Kinds,
  name: string,
  local: Local,
): Promise<number> {
  const dir = await leadDir(root)
  const line = (event: JobLine["event"], more: Partial<JobLine> = {}): JobLine => ({
    at: new Date().toISOString(),
    event,
    job: name,
    type: "local",
    pid: process.pid,
    ...local.more,
    ...more,
  })
  for (let waited = false; ; waited = true) {
    const release = await hold(root, START_LOCK, true, 250)
    let wait: string | undefined
    try {
      const holder = heldBy(readJobs(dir), name, process.pid)
      if (holder !== undefined) refuse(`${name} is held by vm ${holder}, another starter`)
      const gate = admission(dir, kinds, name, [], process.pid)
      if (gate.refused !== undefined) refuse(gate.refused)
      wait = gate.wait
      if (wait === undefined) {
        await local.claim?.()
        appendJob(dir, line("start"))
      }
    } finally {
      release()
    }
    if (wait === undefined) break
    if (!waited)
      say(`${name}: waiting, ${wait}; checking again within ${MACHINERY_RECHECK_SECONDS} s`)
    await nextCheck(dir)
  }
  let code: number | undefined
  let output = ""
  let ended = false
  const end = (exit: number): void => {
    if (ended) return
    ended = true
    appendJob(dir, line("end", { exit, ...spent(output) }))
  }
  const forget = endOnSignal(end)
  try {
    const opened = await local.open(dir)
    const log = logOf(dir, name)
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, "")
    const ran = await run(name, ["bash", "-c", 'exec "$@" 2>&1', name, ...opened.command], {
      cwd: opened.cwd,
      env: opened.env,
      quiet: true,
      onStdout: (text) => appendFileSync(log, text),
    }).finally(() => opened.close?.())
    output = ran.stdout
    code = ran.code
    appendFileSync(log, `${output === "" || output.endsWith("\n") ? "" : "\n"}== exit ${code}\n`)
    say(`${name}: exit ${code} (log: ${log})`)
    return ran.code
  } finally {
    forget()
    try {
      if (code === 75 && spends(kinds, name)) await pause(root, dir, spendOf(output).resets)
    } finally {
      end(code ?? 1)
    }
  }
}

export const jobHere = (
  root: string,
  kinds: Kinds,
  name: string,
  commit: string,
  command: readonly string[],
  files: readonly string[],
  out: string | undefined,
): Promise<number> =>
  onThisMachine(root, kinds, name, {
    open: async () => {
      const folder = mkdtempSync(join(tmpdir(), "pstack-job-"))
      const tree = join(folder, "tree")
      await git(root, ["worktree", "add", "--quiet", "--detach", tree, commit])
      for (const each of ["in", "out"]) mkdirSync(join(folder, each))
      for (const file of files) copyFileSync(file, join(folder, "in", basename(file)))
      say(`${name}: in ${tree}`)
      return {
        cwd: tree,
        command,
        env: { ...process.env, PSTACK_JOB: folder, PSTACK_OUT: join(folder, "out") },
        close: async () => {
          try {
            if (out !== undefined) cpSync(join(folder, "out"), out, { recursive: true })
          } finally {
            await git(root, ["worktree", "remove", "--force", tree])
            rmSync(folder, { recursive: true, force: true })
          }
        },
      }
    },
  })
