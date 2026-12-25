import type { z } from "zod"

import { retainExitCleanup } from "./exit"
import { fail } from "./step"

export interface Question {
  readonly text: string
  readonly answeredBy: string
}

type Fits = z.ZodType<string, string>

const TRIES = 3
const CTRL_C = "\u0003"
const CTRL_D = "\u0004"
const ENDS = /\r\n?|\n|\u0003|\u0004/u
const ERASE = new Set(["\u007f", "\b"])
const KILL = "\u0015"

let pending = ""

export const canAsk = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true

function ready(question: Question): void {
  if (!canAsk()) fail(`no terminal to ask "${question.text}" in: give ${question.answeredBy}`)
}

const more = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    const stdin = process.stdin
    const settle = (text: string | undefined) => {
      stdin.off("data", onData)
      stdin.off("end", onEnd)
      stdin.pause()
      resolve(text)
    }
    const onData = (text: string) => settle(text)
    const onEnd = () => settle(undefined)
    stdin.setEncoding("utf8")
    stdin.on("data", onData).on("end", onEnd).resume()
  })

const edited = (line: string): string =>
  [...line]
    .reduce<readonly string[]>(
      (kept, char) => (char === KILL ? [] : ERASE.has(char) ? kept.slice(0, -1) : [...kept, char]),
      [],
    )
    .join("")

function interrupt(): Promise<never> {
  process.kill(process.pid, "SIGINT")
  return new Promise(() => {})
}

async function answer(
  question: Question,
  prompt: string,
  takes: "the line" | "the read" = "the line",
): Promise<string> {
  process.stdout.write(prompt)
  let end = ENDS.exec(pending)
  while (end === null) {
    const text = await more()
    if (text === undefined) return fail(`no answer to "${question.text}"`)
    pending += text
    end = ENDS.exec(pending)
  }
  if (end[0] === CTRL_C) return interrupt()
  if (end[0] === CTRL_D) return fail(`no answer to "${question.text}"`)
  const line = edited(pending.slice(0, end.index))
  const rest = pending.slice(end.index + end[0].length)
  pending = takes === "the read" ? "" : rest
  return takes === "the read" && rest !== "" ? `${line}${end[0]}${rest}` : line
}

async function fitting(
  question: Question,
  fits: Fits,
  asked: () => Promise<string>,
): Promise<string> {
  for (let tried = 1; ; tried += 1) {
    const read = fits.safeParse(await asked())
    if (read.success) return read.data
    const reason = read.error.issues.map((issue) => issue.message).join("; ")
    if (tried === TRIES) {
      return fail(
        `${question.text}: refused ${TRIES} times (${reason}): give ${question.answeredBy}`,
      )
    }
    process.stdout.write(`refused: ${reason}\n`)
  }
}

export async function choose(
  question: Question,
  options: readonly string[],
  fallback: number,
): Promise<number> {
  ready(question)
  const numbers = options.map((_, at) => `${at + 1}`)
  process.stdout.write(
    `${[question.text, ...options.map((option, at) => `  ${at + 1}. ${option}`)].join("\n")}\n`,
  )
  const prompt = `Choose ${numbers.join(", ").replace(/, (\d+)$/u, " or $1")} [${fallback}]: `
  for (;;) {
    const reply = (await answer(question, prompt)).trim()
    if (reply === "") return fallback
    if (numbers.includes(reply)) return Number(reply)
  }
}

export async function confirm(question: Question, yes: boolean): Promise<boolean> {
  ready(question)
  for (;;) {
    const reply = (await answer(question, `${question.text} ${yes ? "[Y/n]" : "[y/N]"} `)).trim()
    if (reply === "") return yes
    if (/^y(es)?$/iu.test(reply)) return true
    if (/^no?$/iu.test(reply)) return false
  }
}

export async function typed(question: Question, fits: Fits, fallback?: string): Promise<string> {
  ready(question)
  const shown = fallback === undefined ? "" : ` [${fallback}]`
  return fitting(question, fits, async () => {
    const line = (await answer(question, `${question.text}${shown}: `)).trim()
    return line === "" ? (fallback ?? "") : line
  })
}

export async function hidden(question: Question, fits: Fits): Promise<string> {
  ready(question)
  return fitting(question, fits, () => unseen(question))
}

async function unseen(question: Question): Promise<string> {
  const stdin = process.stdin
  stdin.setRawMode(true)
  const restore = () => {
    stdin.setRawMode(false)
    process.stdout.write("\n")
  }
  const forget = retainExitCleanup(restore)
  try {
    return await answer(question, `${question.text}: `, "the read")
  } finally {
    forget()
    restore()
  }
}
