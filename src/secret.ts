import { parseArgs } from "node:util"

import { canAsk, hidden } from "./ask"
import { repositoryRoot } from "./repo"
import {
  accountOf,
  hasSecret,
  removeSecret,
  SIGN_IN_SECRETS,
  secretValue,
  storeOf,
  writeSecret,
} from "./secrets"
import { cloneProfile } from "./sign-in"
import { fail, say, script } from "./step"

const USAGE =
  "usage: pstack secret set <name> [--profile <p>] [--replace] | list [--profile <p>] [--json] | rm <name> [--profile <p>]"

async function set(profile: string, name: string, replace: boolean): Promise<void> {
  accountOf(profile, name)
  const asked = { text: `${name} of profile ${profile}`, answeredBy: "the value on stdin" }
  const given = canAsk() ? await hidden(asked, secretValue) : await Bun.stdin.text()
  const changed = await writeSecret(profile, name, given, { replace })
  const { name: store } = await storeOf()
  say(`${name} of profile ${profile}: ${changed ? "stored" : "unchanged"} in ${store}`)
}

async function list(profile: string, json: boolean): Promise<void> {
  const store = await storeOf()
  const secrets = await Promise.all(
    SIGN_IN_SECRETS.map(async (name) => ({ name, stored: await hasSecret(profile, name) })),
  )
  if (json) {
    console.log(JSON.stringify({ store: store.name, why: store.why, profile, secrets }))
    return
  }
  const lines = secrets.map((held) => `  ${held.name}: ${held.stored ? "stored" : "not stored"}`)
  console.log([`store: ${store.name}, ${store.why}`, `profile ${profile}:`, ...lines].join("\n"))
}

async function rm(profile: string, name: string): Promise<void> {
  if (!(await hasSecret(profile, name))) {
    say(`profile ${profile} holds no ${name}`)
    return
  }
  await removeSecret(profile, name)
  say(`${name} of profile ${profile}: removed`)
}

export async function main(): Promise<void> {
  const parsed = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
          profile: { type: "string" },
          replace: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
      })
    } catch {
      return fail(USAGE)
    }
  })()
  const [command, name, ...extra] = parsed.positionals
  const { replace, json } = parsed.values
  const named = name !== undefined && extra.length === 0 && !json
  const run =
    command === "set" && named
      ? (profile: string) => set(profile, name, replace)
      : command === "rm" && named && !replace
        ? (profile: string) => rm(profile, name)
        : command === "list" && name === undefined && !replace
          ? (profile: string) => list(profile, json)
          : fail(USAGE)
  await run(parsed.values.profile ?? (await cloneProfile(await repositoryRoot())))
}

if (import.meta.main) await script(main)
