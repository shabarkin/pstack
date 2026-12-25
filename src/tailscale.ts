import { existsSync } from "node:fs"
import { z } from "zod"

import { type Ran, run } from "./step"

export const TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
const TAILSCALE_MS = 60_000

const status = z.looseObject({
  BackendState: z.string(),
  Self: z.looseObject({ DNSName: z.string().optional() }).optional(),
})

const served = z.looseObject({
  Web: z
    .record(
      z.string(),
      z.looseObject({
        Handlers: z.record(z.string(), z.looseObject({ Proxy: z.string().optional() })).optional(),
      }),
    )
    .optional(),
})

export interface Tailnet {
  readonly state: string
  readonly name: string | undefined
}

// why: a test stands a fake in for the macOS app, which no other machine has.
const app = (): string => process.env.PSTACK_TAILSCALE_APP || TAILSCALE_APP

export function tailscaleCli(): string | undefined {
  return Bun.which("tailscale") ?? (existsSync(app()) ? app() : undefined)
}

const asked = (cli: string, args: readonly string[]): Promise<Ran> =>
  run(`tailscale ${args.join(" ")}`, [cli, ...args], {
    cwd: process.cwd(),
    quiet: true,
    timeoutMs: TAILSCALE_MS,
  })

const json = (ran: Ran): unknown => {
  try {
    return JSON.parse(ran.stdout)
  } catch {
    return undefined
  }
}

export async function tailnet(cli: string): Promise<Tailnet> {
  const read = status.safeParse(json(await asked(cli, ["status", "--json"])))
  if (!read.success) return { state: "unreadable", name: undefined }
  const name = read.data.Self?.DNSName?.replace(/\.$/u, "")
  return { state: read.data.BackendState, name: name === "" ? undefined : name }
}

export async function serves(cli: string, port: number, target: string): Promise<boolean> {
  const web = served.safeParse(json(await asked(cli, ["serve", "status", "--json"]))).data?.Web
  return Object.entries(web ?? {}).some(
    ([at, each]) =>
      at.endsWith(`:${port}`) &&
      Object.values(each.Handlers ?? {}).some((handler) => handler.Proxy === target),
  )
}

export const serveArgs = (port: number, target: string): readonly string[] => [
  "serve",
  "--bg",
  `--https=${port}`,
  target,
]

export const serve = (cli: string, port: number, target: string): Promise<Ran> =>
  asked(cli, serveArgs(port, target))
