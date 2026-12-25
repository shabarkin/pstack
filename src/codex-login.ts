import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"

import { TTL_MARGIN_SECONDS } from "./jobs"
import { type Item, missing, ok } from "./readiness"
import { holdFile } from "./repo"
import { converse, say } from "./step"
import { userFolder } from "./user-folder"
import type { Credential } from "./vm"

export const CODEX_LOGIN = "the Codex login"
const LOG_IN = "codex login, then pstack setup --logins claude,codex"
const CONSENT = "pstack setup --logins claude,codex in a terminal"
const RENEWAL_MS = 60_000
const LOCK_EVERY_MS = 250
const ACCOUNT_READ = 2
const REQUESTS = [
  { id: 1, method: "initialize", params: { clientInfo: { name: "pstack", version: "1" } } },
  { method: "initialized" },
  { id: ACCOUNT_READ, method: "account/read", params: { refreshToken: true } },
].map((request) => JSON.stringify(request))

const claims = z.looseObject({ iat: z.number(), exp: z.number() })

const refusalSchema = z.strictObject({ login: z.string(), detail: z.string() })

const tokensSchema = z.looseObject({
  id_token: z.string(),
  access_token: z.string().min(1),
  refresh_token: z.string(),
})

const loginSchema = z.looseObject({
  auth_mode: z.string().optional(),
  OPENAI_API_KEY: z.string().nullish(),
  tokens: tokensSchema.nullish(),
})

const answerSchema = z.looseObject({
  id: z.literal(ACCOUNT_READ),
  error: z.looseObject({ message: z.string() }).optional(),
})

interface ChatGpt {
  readonly kind: "chatgpt"
  readonly mode: string
  readonly tokens: z.infer<typeof tokensSchema>
  readonly iat: number
  readonly exp: number
  readonly text: string
}

interface ApiKey {
  readonly kind: "api key"
  readonly mode: string
  readonly key: string
  readonly text: string
}

export type CodexLogin = ChatGpt | ApiKey

export interface Refused {
  readonly detail: string
  readonly next: string
}

export interface Copy {
  readonly credential: Credential
  readonly values: readonly string[]
}

export const loginFile = (): string =>
  join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json")

const now = (): number => Math.floor(Date.now() / 1000)

const span = (seconds: number): string =>
  `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`

const at = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z")

function lifeOf(token: string) {
  try {
    const payload = Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")
    return claims.safeParse(JSON.parse(payload)).data
  } catch {
    return undefined
  }
}

export function codexLogin(file = loginFile()): CodexLogin | Refused {
  if (!existsSync(file)) return { detail: `no Codex login at ${file}`, next: LOG_IN }
  const text = readFileSync(file, "utf8")
  const read = (() => {
    try {
      return loginSchema.safeParse(JSON.parse(text)).data
    } catch {
      return undefined
    }
  })()
  const unread = { detail: `${file} holds no Codex login`, next: LOG_IN }
  if (read === undefined) return unread
  const { auth_mode: mode, OPENAI_API_KEY: key, tokens } = read
  if (key && (mode ?? "apikey") === "apikey") return { kind: "api key", mode: "apikey", key, text }
  if (!tokens) return unread
  const life = lifeOf(tokens.access_token)
  if (life === undefined) {
    return { detail: `the access token in ${file} names no iat and exp`, next: LOG_IN }
  }
  return { kind: "chatgpt", mode: mode ?? "chatgpt", tokens, ...life, text }
}

const due = (login: ChatGpt, need: number): boolean =>
  login.exp - now() < Math.max((login.exp - login.iat) / 2, need)

const digest = (text: string): string => createHash("sha256").update(text).digest("hex")

const keyOf = (file: string): string => digest(realpathSync(file)).slice(0, 8)

const lockOf = (file: string): string => join(userFolder(), "locks", `codex-${keyOf(file)}`)

const refusalOf = (file: string): string => join(userFolder(), "codex", `${keyOf(file)}.json`)

function remember(file: string, detail: string): void {
  if (!existsSync(file)) return
  const path = refusalOf(file)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify({ login: digest(readFileSync(file, "utf8")), detail })}\n`)
}

function refusedBefore(file: string, text: string): string | undefined {
  const path = refusalOf(file)
  if (!existsSync(path)) return undefined
  try {
    const read = refusalSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data
    return read?.login === digest(text) ? read.detail : undefined
  } catch {
    return undefined
  }
}

async function askCodex(): Promise<string | undefined> {
  try {
    const read = await converse("codex app-server", ["codex", "app-server"], {
      cwd: process.cwd(),
      quiet: true,
      secret: true,
      timeoutMs: RENEWAL_MS,
      lines: REQUESTS,
      until: (line) => answerOf(line) !== undefined,
    })
    const error = answerOf(read.at(-1) ?? "")?.error
    return error === undefined ? undefined : `codex app-server answered: ${error.message}`
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function answerOf(line: string) {
  try {
    return answerSchema.safeParse(JSON.parse(line)).data
  } catch {
    return undefined
  }
}

async function renewed(file: string, need: number): Promise<CodexLogin | Refused> {
  const release = await holdFile(lockOf(file), true, LOCK_EVERY_MS, (held) =>
    say(`the Codex login: waiting for its renewal, ${held}`),
  )
  try {
    const before = codexLogin(file)
    if (!("kind" in before) || before.kind !== "chatgpt" || !due(before, need)) return before
    say(`the Codex login: renewing ${file} through codex app-server`)
    const failed = await askCodex()
    const again = { next: LOG_IN }
    if (failed !== undefined) return { detail: `its renewal failed: ${failed}`, ...again }
    const after = codexLogin(file)
    if ("kind" in after && after.text === before.text) {
      return { detail: `codex app-server left ${file} unchanged`, ...again }
    }
    return after
  } finally {
    release()
  }
}

const copyOf = (login: CodexLogin): Copy => {
  const placed =
    login.kind === "chatgpt"
      ? { auth_mode: login.mode, tokens: { ...login.tokens, refresh_token: "" } }
      : { auth_mode: login.mode, OPENAI_API_KEY: login.key }
  return {
    credential: { host: "codex", file: "auth.json", value: `${JSON.stringify(placed, null, 2)}\n` },
    values:
      login.kind === "chatgpt" ? [login.tokens.access_token, login.tokens.id_token] : [login.key],
  }
}

const unconsented = (file: string): Refused => ({
  detail: `the Codex login at ${file} is an API key, which the profile has no consent to copy`,
  next: CONSENT,
})

export async function codexCopy(ttl: number, consent: boolean): Promise<Copy | Refused> {
  const file = loginFile()
  const need = ttl + TTL_MARGIN_SECONDS
  const read = codexLogin(file)
  const renewing = "kind" in read && read.kind === "chatgpt" && due(read, need)
  const login = renewing ? await renewed(file, need) : read
  const copy = copyFrom(file, login, need, consent)
  if (renewing && "detail" in copy) remember(file, copy.detail)
  return copy
}

function copyFrom(
  file: string,
  login: CodexLogin | Refused,
  need: number,
  consent: boolean,
): Copy | Refused {
  if (!("kind" in login)) return login
  if (login.kind === "api key") return consent ? copyOf(login) : unconsented(file)
  const left = login.exp - now()
  if (left < need) {
    return {
      detail: `the Codex login at ${file} holds ${span(Math.max(left, 0))}, under the ${span(need)} the job needs`,
      next: LOG_IN,
    }
  }
  return copyOf(login)
}

export function codexLife(consent: boolean): Item {
  const file = loginFile()
  const login = codexLogin(file)
  if (!("kind" in login)) return missing(CODEX_LOGIN, login.detail, login.next)
  if (login.kind === "api key") {
    if (!consent) {
      const refused = unconsented(file)
      return missing(CODEX_LOGIN, refused.detail, refused.next)
    }
    return ok(CODEX_LOGIN, `an API key at ${file}`)
  }
  const refused = refusedBefore(file, login.text)
  if (refused !== undefined) return missing(CODEX_LOGIN, refused, LOG_IN)
  const left = login.exp - now()
  return ok(
    CODEX_LOGIN,
    left > 0
      ? `a ChatGPT login at ${file}, its access token valid for ${span(left)} more, until ${at(login.exp)}`
      : `a ChatGPT login at ${file}, its access token expired at ${at(login.exp)}`,
  )
}
