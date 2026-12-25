import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { z } from "zod"

import { Failed, fail, type Ran, run, stop } from "./step"
import { userFolder } from "./user-folder"

export const SECRET_NAME = /^[a-z][a-z0-9-]{0,62}$/u
export const SIGN_IN_SECRETS = ["hub-key", "tailscale-auth-key", "claude-token", "agy-login"]

const SERVICE = "pstack"
const STORES = ["keychain", "secret-tool", "file"] as const
const LOCKED = "User interaction is not allowed"
const NOT_FOUND = 44
const PRINTABLE_ASCII = /^[ -~]*$/u

export interface Store {
  readonly name: (typeof STORES)[number]
  readonly why: string
}

interface Keeper {
  readonly read: (account: string) => Promise<string | undefined>
  readonly has: (account: string) => Promise<boolean>
  readonly write: (account: string, value: string) => Promise<void>
  readonly remove: (account: string) => Promise<void>
}

const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`

export class StoreRefused extends Failed {
  constructor(
    readonly detail: string,
    readonly next: string,
  ) {
    super(`${detail}: ${next}`, 1)
  }
}

export function closed(path: string, mode: "600" | "700"): void {
  const stat = statSync(path, { throwIfNoEntry: false })
  if (stat === undefined || (stat.mode & 0o077) === 0) return
  const now = (stat.mode & 0o777).toString(8)
  throw new StoreRefused(`${path} is open to others (mode ${now})`, `chmod ${mode} ${quoted(path)}`)
}

export function writeClosed(file: string, value: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const written = join(dirname(file), `.${basename(file)}.${randomUUID()}`)
  try {
    writeFileSync(written, value, { mode: 0o600, flag: "wx" })
    renameSync(written, file)
  } finally {
    rmSync(written, { force: true })
  }
}

function fileOf(account: string): string {
  const file = join(userFolder(), "secrets", ...account.split("/"))
  closed(dirname(dirname(file)), "700")
  closed(dirname(file), "700")
  return file
}

const inFiles: Keeper = {
  read: async (account) => {
    const file = fileOf(account)
    if (!existsSync(file)) return undefined
    closed(file, "600")
    return readFileSync(file, "utf8")
  },
  has: async (account) => existsSync(fileOf(account)),
  write: async (account, value) => writeClosed(fileOf(account), value),
  remove: async (account) => rmSync(fileOf(account), { force: true }),
}

const unseen = (stdin?: string, timeoutMs?: number) => ({
  cwd: process.cwd(),
  quiet: true,
  secret: true,
  ...(stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin) }),
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
})

async function security(args: readonly string[], stdin?: string): Promise<Ran> {
  const ran = await run("security", ["security", ...args], unseen(stdin))
  if (ran.stderr.includes(LOCKED)) {
    throw new StoreRefused(
      "the login Keychain is locked",
      "security unlock-keychain, then run this again",
    )
  }
  return ran
}

const item = (account: string): readonly string[] => ["-s", SERVICE, "-a", account]

function found(ran: Ran): boolean {
  if (ran.code !== 0 && ran.code !== NOT_FOUND) stop(ran)
  return ran.code === 0
}

const inKeychain: Keeper = {
  read: async (account) => {
    const ran = await security(["find-generic-password", ...item(account), "-w"])
    return found(ran) ? ran.stdout.replace(/\n$/u, "") : undefined
  },
  has: async (account) => found(await security(["find-generic-password", ...item(account)])),
  write: async (account, value) => {
    const hex = Buffer.from(value).toString("hex")
    const ran = await security(
      ["-i"],
      `add-generic-password -U ${item(account).join(" ")} -X ${hex}\n`,
    )
    if (ran.code !== 0) stop(ran)
  },
  remove: async (account) => {
    found(await security(["delete-generic-password", ...item(account)]))
  },
}

const attributes = (account: string): readonly string[] => ["service", SERVICE, "account", account]

const secretTool = (args: readonly string[], stdin?: string, timeoutMs?: number): Promise<Ran> =>
  run("secret-tool", ["secret-tool", ...args], unseen(stdin, timeoutMs))

const lookup = (account: string, timeoutMs?: number): Promise<Ran> =>
  secretTool(["lookup", ...attributes(account)], undefined, timeoutMs)

const answered = (ran: Ran): boolean =>
  ran.code === 0 || (ran.code === 1 && ran.stderr.trim() === "")

const inSecretService: Keeper = {
  read: async (account) => {
    const ran = await lookup(account)
    if (!answered(ran)) stop(ran)
    return ran.code === 0 ? ran.stdout.replace(/\n$/u, "") : undefined
  },
  has: async (account) => (await inSecretService.read(account)) !== undefined,
  write: async (account, value) => {
    const label = `pstack ${account}`
    const ran = await secretTool(["store", "--label", label, ...attributes(account)], value)
    if (ran.code !== 0) stop(ran)
  },
  remove: async (account) => {
    const ran = await secretTool(["clear", ...attributes(account)])
    if (ran.code !== 0) stop(ran)
  },
}

async function chosen(): Promise<Store> {
  const named = process.env.PSTACK_SECRET_STORE ?? ""
  if (named !== "") {
    const name = STORES.find((store) => store === named)
    if (name === undefined) fail(`PSTACK_SECRET_STORE is ${STORES.join(", ")}, not ${named}`)
    return { name, why: "PSTACK_SECRET_STORE names it" }
  }
  if (process.platform === "darwin") return { name: "keychain", why: "macOS's login Keychain" }
  const file = (why: string): Store => ({ name: "file", why })
  if ((process.env.DBUS_SESSION_BUS_ADDRESS ?? "") === "") {
    return file("no DBUS_SESSION_BUS_ADDRESS, so no Secret Service to ask")
  }
  if (Bun.which("secret-tool") === null) return file("no secret-tool on PATH")
  const probe = await lookup(`${SERVICE}-probe`, 30_000)
  if (!answered(probe)) return file(`secret-tool lookup did not answer: exit ${probe.code}`)
  return { name: "secret-tool", why: "the Secret Service answers on the session bus" }
}

let picked: Promise<Store> | undefined

export const storeOf = (): Promise<Store> => {
  picked ??= chosen()
  return picked
}

const KEEPERS = { keychain: inKeychain, "secret-tool": inSecretService, file: inFiles }

async function where(profile: string, name: string) {
  const account = accountOf(profile, name)
  return { keeper: KEEPERS[(await storeOf()).name], account }
}

export function accountOf(profile: string, name: string): string {
  if (!SECRET_NAME.test(profile)) fail(`a profile's name is ${SECRET_NAME.source}`)
  if (!SECRET_NAME.test(name)) fail(`a secret's name is ${SECRET_NAME.source}`)
  return `${profile}/${name}`
}

export const secretValue = z
  .string()
  .transform((given) => given.replace(/\r?\n$/u, ""))
  .refine((value) => value !== "", "an empty value")
  .refine(
    (value) => PRINTABLE_ASCII.test(value),
    "a value is one line of printable ASCII, and this one holds a control byte or a character past ASCII",
  )

export async function readSecret(profile: string, name: string): Promise<string> {
  const { keeper, account } = await where(profile, name)
  const value = await keeper.read(account)
  if (value === undefined) {
    fail(`profile ${profile} holds no ${name}: pstack secret set ${name} --profile ${profile}`)
  }
  return value
}

export async function hasSecret(profile: string, name: string): Promise<boolean> {
  const { keeper, account } = await where(profile, name)
  return keeper.has(account)
}

export async function writeSecret(
  profile: string,
  name: string,
  given: string,
  options: { readonly replace: boolean },
): Promise<boolean> {
  const { keeper, account } = await where(profile, name)
  const read = secretValue.safeParse(given)
  if (!read.success) fail(`${name}: ${read.error.issues.map((issue) => issue.message).join("; ")}`)
  const value = read.data
  const now = await keeper.read(account)
  if (now === value) return false
  if (now !== undefined && !options.replace) {
    fail(`profile ${profile} already holds a different ${name}: --replace rotates it`)
  }
  await keeper.write(account, value)
  return true
}

export async function removeSecret(profile: string, name: string): Promise<void> {
  const { keeper, account } = await where(profile, name)
  await keeper.remove(account)
}
