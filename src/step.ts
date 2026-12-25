import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { basename, dirname } from "node:path"

import { retainCommand, retainExitCleanup } from "./exit"

export type Env = Readonly<Record<string, string | undefined>>

export interface StepOptions {
  readonly cwd: string
  readonly env?: Env
  readonly log?: string
  readonly quiet?: boolean
  readonly stdin?: Uint8Array
  readonly onStdout?: (text: string) => void
  readonly timeoutMs?: number
  readonly secret?: boolean
}

export interface Ran {
  readonly label: string
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly log: string | undefined
  readonly secret: boolean
}

const TIMEOUT_MS = 6 * 60 * 60_000

export function say(line: string): void {
  console.log(`== ${new Date().toISOString().slice(11, 19)} ${line}`)
}

const GROUPED = process.platform !== "win32"

const named = (label: string, command: readonly string[], options: StepOptions): string =>
  options.secret === true ? basename(command[0] ?? label) : label

const signals =
  (child: ReturnType<typeof Bun.spawn>) =>
  (name: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      if (GROUPED) process.kill(-child.pid, name)
      else child.kill(name)
    } catch {}
  }

async function drain(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onText?: (text: string) => void,
): Promise<string> {
  const decoder = new TextDecoder()
  let all = ""
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    const text = decoder.decode(part.value, { stream: true })
    onText?.(text)
    all += text
  }
  const last = decoder.decode()
  onText?.(last)
  return all + last
}

export async function run(
  label: string,
  command: readonly string[],
  options: StepOptions,
): Promise<Ran> {
  const shown = named(label, command, options)
  if (options.quiet !== true) say(shown)
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stdout: "pipe",
    stderr: "pipe",
    detached: GROUPED,
  })
  const signal = signals(child)
  const forget = retainCommand(
    async (graceMs) => {
      signal("SIGTERM")
      await Promise.race([child.exited, Bun.sleep(graceMs)])
    },
    () => signal("SIGKILL"),
  )
  const readers = [child.stdout.getReader(), child.stderr.getReader()] as const
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  let late = false
  const timer = setTimeout(() => {
    late = true
    signal("SIGKILL")
    for (const reader of readers) void reader.cancel().catch(() => {})
  }, timeoutMs)
  try {
    const [stdout, stderr, code] = await Promise.all([
      drain(readers[0], options.onStdout),
      drain(readers[1]),
      child.exited,
    ])
    const ran = late
      ? { code: 124, stdout, stderr: `${stderr}\nkilled after ${timeoutMs / 60_000} minutes` }
      : { code, stdout, stderr }
    const secret = options.secret === true
    const log = secret ? undefined : options.log
    if (log !== undefined) {
      mkdirSync(dirname(log), { recursive: true })
      writeFileSync(log, `${ran.stdout}${ran.stderr}`)
    }
    return { label: shown, ...ran, log, secret }
  } finally {
    clearTimeout(timer)
    forget()
  }
}

export class Failed extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly output = "",
  ) {
    super(message)
  }
}

export function fail(message: string, code = 1): never {
  throw new Failed(message, code)
}

export const tail = (output: string): string => output.trimEnd().split("\n").slice(-40).join("\n")

export function stop(ran: Ran): never {
  const where = ran.log === undefined ? "" : ` (${ran.log})`
  throw new Failed(
    `${ran.label}, exit ${ran.code}${where}`,
    ran.code,
    ran.secret ? "" : tail(`${ran.stdout}${ran.stderr}`),
  )
}

export function report(failed: Failed): void {
  if (failed.output.length > 0) console.error(failed.output)
  console.error(`FAILED: ${failed.message}`)
}

export async function script(body: () => Promise<void>, failedCode?: number): Promise<void> {
  try {
    await body()
  } catch (error) {
    if (!(error instanceof Failed)) throw error
    report(error)
    process.exit(failedCode ?? error.code)
  }
}

function runHeld(
  label: string,
  command: readonly string[],
  options: StepOptions,
  stdin: "ignore" | "inherit",
): number {
  say(label)
  const ran = Bun.spawnSync([...command], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdin,
    stdout: "inherit",
    stderr: "inherit",
    timeout: TIMEOUT_MS,
  })
  return ran.exitedDueToTimeout === true ? 124 : (ran.exitCode ?? 1)
}

export function runNow(label: string, command: readonly string[], options: StepOptions): number {
  return runHeld(label, command, options, "ignore")
}

export function runTerminal(
  label: string,
  command: readonly string[],
  options: StepOptions,
): number {
  return runHeld(label, command, options, "inherit")
}

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const part of stream) {
    const lines = (rest + decoder.decode(part, { stream: true })).split("\n")
    rest = lines.pop() ?? ""
    yield* lines
  }
  if (rest.length > 0) yield rest
}

const ignoringClosedPipe = (write: () => unknown): Promise<unknown> =>
  Promise.resolve()
    .then(write)
    .catch(() => undefined)

export interface Conversation {
  readonly lines: readonly string[]
  readonly until: (line: string) => boolean
  readonly timeoutMs: number
}

export async function converse(
  label: string,
  command: readonly string[],
  options: StepOptions & Conversation,
): Promise<readonly string[]> {
  const shown = named(label, command, options)
  if (options.quiet !== true) say(shown)
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: GROUPED,
  })
  const signal = signals(child)
  const forget = retainExitCleanup(() => signal("SIGKILL"))
  const stderr = new Response(child.stderr).text()
  let late = false
  const timer = setTimeout(() => {
    late = true
    signal("SIGKILL")
  }, options.timeoutMs)
  const fed = ignoringClosedPipe(async () => {
    await child.stdin.write(options.lines.map((line) => `${line}\n`).join(""))
    await child.stdin.flush()
  })
  try {
    const read: string[] = []
    let answered = false
    for await (const line of linesOf(child.stdout)) {
      read.push(line)
      answered = options.until(line)
      if (answered) break
    }
    await fed
    await child.stdin.end()
    const code = await child.exited
    if (answered) return read
    return stop({
      label: `${shown}, no answer`,
      code: late ? 124 : code === 0 ? 1 : code,
      stdout: read.join("\n"),
      stderr: late ? `${await stderr}\nkilled after ${options.timeoutMs} ms` : await stderr,
      log: undefined,
      secret: options.secret === true,
    })
  } finally {
    clearTimeout(timer)
    forget()
  }
}

export async function step(
  label: string,
  command: readonly string[],
  options: StepOptions,
): Promise<string> {
  const ran = await run(label, command, options)
  if (ran.code !== 0) stop(ran)
  return ran.stdout
}

export function gitNow(
  cwd: string,
  args: readonly string[],
): { readonly ok: boolean; readonly out: string } {
  const ran = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  return { ok: ran.exitCode === 0, out: ran.stdout.toString().trim() }
}

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  return (await step(`git ${args.join(" ")}`, ["git", ...args], { cwd, quiet: true })).trim()
}

export interface Serving {
  readonly stdout: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
  stop(): Promise<string>
}

export function serve(label: string, command: readonly string[], options: StepOptions): Serving {
  if (options.quiet !== true) say(label)
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: GROUPED,
  })
  const signal = signals(child)
  const forget = retainExitCleanup(() => signal("SIGKILL"))
  const stderr = new Response(child.stderr).text()
  return {
    stdout: child.stdout,
    exited: child.exited,
    async stop() {
      signal("SIGTERM")
      const late = setTimeout(() => signal("SIGKILL"), 10_000)
      await child.exited
      clearTimeout(late)
      forget()
      return stderr
    },
  }
}

export interface Detached {
  readonly pid: number
  readonly exited: Promise<number>
}

export function detach(
  label: string,
  command: readonly string[],
  options: StepOptions & { readonly log: string },
): Detached {
  if (options.quiet !== true) say(label)
  mkdirSync(dirname(options.log), { recursive: true })
  const fd = openSync(options.log, "a")
  try {
    const child = Bun.spawn([...command], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdin: "ignore",
      stdout: fd,
      stderr: fd,
      detached: true,
    })
    child.unref()
    return { pid: child.pid, exited: child.exited }
  } finally {
    closeSync(fd)
  }
}
