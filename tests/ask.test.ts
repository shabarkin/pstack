import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { converse, serve } from "../src/step"
import { count, inTerminal } from "./terminal"

const SRC = resolve(import.meta.dir, "..", "src")
const ZOD = Bun.resolveSync("zod", SRC)

let root: string
let saved: string
let env: Record<string, string>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pstack ask "))
  saved = join(root, "answers")
  env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    XDG_CONFIG_HOME: join(root, ".config"),
    CODEX_HOME: join(root, ".codex"),
    ANSWERS: saved,
  }
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const child = (body: string): readonly string[] => [
  process.execPath,
  "-e",
  [
    `import * as ask from ${JSON.stringify(join(SRC, "ask.ts"))}`,
    `import * as step from ${JSON.stringify(join(SRC, "step.ts"))}`,
    `import { z } from ${JSON.stringify(ZOD)}`,
    'import { appendFileSync } from "node:fs"',
    'const put = (value) => appendFileSync(process.env.ANSWERS, JSON.stringify(value) + "\\n")',
    body,
  ].join("\n"),
]

const answers = (): unknown[] =>
  existsSync(saved)
    ? readFileSync(saved, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : []

test("choose asks again after an answer that is no option and takes Enter as its marked default, confirm takes n, y and Enter as marked, and typed takes a line or its default", async () => {
  const terminal = inTerminal(
    child(`
      const where = { text: "Where do card jobs run?", answeredBy: "--runner" }
      put(await ask.choose(where, ["on this machine", "on boat VMs"], 1))
      put(await ask.choose(where, ["on this machine", "on boat VMs"], 2))
      const keep = { text: "Keep the sign-in?", answeredBy: "--keep" }
      put(await ask.confirm(keep, true))
      put(await ask.confirm(keep, false))
      put(await ask.confirm(keep, true))
      put(await ask.confirm(keep, false))
      const base = { text: "Base branch", answeredBy: "--base" }
      put(await ask.typed(base, z.string(), "main"))
      put(await ask.typed(base, z.string(), "main"))
    `),
    { cwd: root, env },
  )
  const choose = "Choose 1 or 2 [1]: "
  const answered: readonly (readonly [string, number, string])[] = [
    [choose, 1, "3"],
    [choose, 2, "2"],
    ["Choose 1 or 2 [2]: ", 1, ""],
    ["[Y/n]", 1, "n"],
    ["[y/N]", 1, "y"],
    ["[Y/n]", 2, ""],
    ["[y/N]", 2, ""],
    ["Base branch [main]: ", 1, "feature"],
    ["Base branch [main]: ", 2, ""],
  ]
  for (const [prompt, times, typed] of answered) {
    await terminal.shows(prompt, times)
    terminal.type(`${typed}\r`)
  }
  expect(await terminal.exited).toBe(0)
  terminal.close()
  expect(answers()).toEqual([2, 2, false, true, true, false, "feature", "main"])
  expect(count(terminal.output(), choose)).toBe(2)
}, 30_000)

test("a hidden answer never shows in the terminal, and Ctrl-C at a hidden prompt exits 130 and leaves the terminal echoing on a new line", async () => {
  const terminal = inTerminal(
    child(`
      const token = { text: "Token", answeredBy: "pstack secret set TOKEN" }
      put(await ask.hidden(token, z.string()))
      put(await ask.hidden(token, z.string()))
    `),
    { cwd: root, env },
  )
  await terminal.shows("Token: ")
  terminal.type("made-up-tokem\x7fn-4242\r")
  await terminal.shows("Token: ", 2)
  terminal.type("\x03")
  expect(await terminal.exited).toBe(130)
  expect(await terminal.next(["stty", "-a"])).toBe(0)
  await terminal.shows("echoe")
  terminal.close()
  expect(answers()).toEqual(["made-up-token-4242"])
  const shown = terminal.output()
  expect(shown).not.toContain("made-up")
  expect(shown.slice(0, shown.indexOf("speed "))).toMatch(/Token: \r?\n$/u)
  expect(shown.split(/\s+/u)).toContain("echo")
}, 30_000)

test("without a terminal on stdin or on stdout each prompt fails at once, reading nothing, and names the flag that answers it", async () => {
  const prompts = child(`
    const runner = { text: "Where do card jobs run?", answeredBy: "--runner boat" }
    for (const prompt of [
      () => ask.choose(runner, ["on this machine", "on boat VMs"], 1),
      () => ask.confirm(runner, true),
      () => ask.typed(runner, z.string(), "boat"),
      () => ask.hidden(runner, z.string()),
    ]) await prompt().then(() => put("answered"), (failed) => put(failed.message))
    if (!process.stdin.isTTY) put(await Bun.stdin.text())
  `)
  writeFileSync(join(root, "input"), "2\ny\n")
  for (const redirect of ['exec "$@" < input', 'exec "$@" > output']) {
    const terminal = inTerminal(["sh", "-c", redirect, "sh", ...prompts], { cwd: root, env })
    expect(await terminal.exited).toBe(0)
    terminal.close()
  }
  const refused = expect.stringContaining("--runner boat")
  expect(answers()).toEqual([
    ...[refused, refused, refused, refused, "2\ny\n"],
    ...[refused, refused, refused, refused],
  ])
}, 30_000)

test("runTerminal hands a child the terminal and returns its code, converse keeps stdin open until the answer it waits for, fails nonzero when the child exits first, by 0 or with its stdin unread and its stderr kept, and kills a child that never answers, and serve sees a child exit on its own", async () => {
  const terminal = inTerminal(
    child(
      'put(step.runTerminal("read a line", ["sh", "-c", "read line; exit ${#line}"], { cwd: process.cwd() }))',
    ),
    { cwd: root, env },
  )
  await terminal.shows("read a line")
  terminal.type("hello\r")
  expect(await terminal.exited).toBe(0)
  terminal.close()
  expect(answers()).toEqual([5])

  const server = [
    'process.stdin.on("end", () => process.exit(0))',
    'let rest = ""',
    'process.stdin.on("data", (part) => {',
    '  const lines = (rest + part).split("\\n")',
    '  rest = lines.pop() ?? ""',
    "  for (const { id } of lines.map((line) => JSON.parse(line)))",
    '    setTimeout(() => process.stdout.write(JSON.stringify({ id, result: { asked: id } }) + "\\n"), 100 * id)',
    "})",
  ].join("\n")
  const requests = [1, 2, 3].map((id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "account/read" }),
  )
  const read = await converse("ask the fake server", [process.execPath, "-e", server], {
    cwd: root,
    env,
    quiet: true,
    lines: requests,
    until: (line) => JSON.parse(line).id === 3,
    timeoutMs: 10_000,
  })
  expect(read.map((line) => JSON.parse(line))).toContainEqual({ id: 3, result: { asked: 3 } })

  const early = { cwd: root, env, quiet: true, until: () => false, timeoutMs: 10_000 }
  const answerOne = 'process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n")'
  await expect(
    converse("ask a server that stops early", [process.execPath, "-e", answerOne], {
      ...early,
      lines: requests,
    }),
  ).rejects.toMatchObject({ code: 1 })
  await expect(
    converse("ask a server that reads nothing", ["sh", "-c", "echo broken >&2; exit 3"], {
      ...early,
      lines: ["x".repeat(1 << 24)],
    }),
  ).rejects.toMatchObject({ code: 3, output: expect.stringContaining("broken") })

  const silent = `require("node:fs").writeFileSync("silent.pid", String(process.pid)); setInterval(() => {}, 1000)`
  await expect(
    converse("ask a silent server", [process.execPath, "-e", silent], {
      cwd: root,
      env,
      quiet: true,
      lines: requests,
      until: () => true,
      timeoutMs: 1_000,
    }),
  ).rejects.toMatchObject({ code: 124 })
  const pid = Number(readFileSync(join(root, "silent.pid"), "utf8"))
  expect(() => process.kill(pid, 0)).toThrow()

  const served = serve("a server that stops", ["sh", "-c", "exit 7"], {
    cwd: root,
    env,
    quiet: true,
  })
  expect(await served.exited).toBe(7)
  await served.stop()
}, 30_000)

test("a failing secret step says only its command's name and leaves what it printed out of report's output and out of every file", () => {
  const value = "made-up-value-7f3a"
  const failing = child(`
    const command = ["sh", "-c", 'echo "$1"; echo "$1" >&2; exit 3', "sh", process.env.VALUE]
    await step.script(async () => {
      await step.step(command.join(" "), command, { cwd: process.cwd(), log: process.cwd() + "/logs/read.log", secret: true })
    })
  `)
  const ran = spawnSync(failing[0] ?? "", failing.slice(1), {
    cwd: root,
    env: { ...env, VALUE: value },
    encoding: "utf8",
  })
  expect(ran.status).toBe(3)
  expect(ran.stderr).toContain("FAILED: sh, exit 3")
  expect(`${ran.stdout}${ran.stderr}`).not.toContain(value)
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  expect(files.filter((file) => readFileSync(file, "utf8").includes(value))).toEqual([])
})
