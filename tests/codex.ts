import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

export const CODEX = String.raw`#!/bin/sh
if [ "$1" = app-server ]; then exec '${process.execPath}' '${import.meta.path}'; fi
mkdir -p "$HOME/seen"
env >> "$HOME/seen/codex.env"
if [ -f "$CODEX_HOME/auth.json" ]; then
  cp "$CODEX_HOME/auth.json" "$HOME/seen/codex-auth.json"
  echo "signed in as $(jq -r '.tokens.access_token // .OPENAI_API_KEY' "$CODEX_HOME/auth.json")" >&2
fi
if [ -f .dev/todo/demo.md ]; then
  mkdir -p .dev/done && git mv .dev/todo/demo.md .dev/done/demo.md
  printf '\n## Result\n\nBuilt by Codex on the VM.\n' >> .dev/done/demo.md
  git add -A && git commit -q -m "docs(dev): the demo card is built" -m "Card: demo"
fi
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"built"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'
`

const base64url = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url")

export const madeUpJwt = (claims: Readonly<Record<string, unknown>>): string =>
  `${base64url({ alg: "none" })}.${base64url(claims)}.made-up-signature`

export function chatgptLogin(iat: number, exp: number, tag: string) {
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: madeUpJwt({ iat, exp, tag, token: "id" }),
      access_token: madeUpJwt({ iat, exp, tag, token: "access" }),
      refresh_token: `made-up-refresh-token-${tag}`,
      account_id: `made-up-account-${tag}`,
    },
    last_refresh: new Date(iat * 1000).toISOString(),
  }
}

// why: codex app-server answers each request on stdin and stops at its end, answered or not.
async function appServer(folder: string, login: string): Promise<void> {
  const record = (line: string) => appendFileSync(join(folder, "calls"), `${line}\n`)
  const answer = (id: unknown, result: unknown) =>
    process.stdout.write(`${JSON.stringify({ id, result })}\n`)
  record("app-server")
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line) as {
      id?: number
      method: string
      params?: unknown
    }
    record(params === undefined ? method : `${method} ${JSON.stringify(params)}`)
    if (method === "initialize") answer(id, { userAgent: "made-up-codex/0.177.3" })
    if (method !== "account/read") continue
    const go = join(folder, "go")
    if (existsSync(join(folder, "hold"))) {
      while (!existsSync(go)) await Bun.sleep(20)
    }
    const renewed = join(folder, "renews for")
    if (existsSync(renewed)) {
      const now = Math.floor(Date.now() / 1000)
      const life = Number(readFileSync(renewed, "utf8"))
      const fresh = chatgptLogin(now, now + life, `renewed-${now}`)
      writeFileSync(login, `${JSON.stringify(fresh, null, 2)}\n`)
    }
    answer(id, { account: { type: "chatgpt", planType: "plus" }, requiresOpenaiAuth: true })
  }
}

if (import.meta.main) {
  const folder = process.env.FAKE_CODEX ?? ""
  const home = process.env.CODEX_HOME ?? join(process.env.HOME ?? "", ".codex")
  await appServer(folder, join(home, "auth.json"))
}
