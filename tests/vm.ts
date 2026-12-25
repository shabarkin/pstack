import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")
export const CHECKOUT = "service"
export const POOL = "pool-a-snapshot-default-"
export const PROFILE = "the-core"
export const TOKEN = `made-up-claude-token-${process.pid}`
export const COPIES = { logins: ["claude"] }

export async function waitFor(ready: () => boolean, what: string, ms = 30_000): Promise<void> {
  for (const until = Date.now() + ms; !ready(); await Bun.sleep(40)) {
    if (Date.now() > until) throw new Error(`no ${what} within ${ms / 1000} s`)
  }
}

export function writeConfig(
  root: string,
  runner: "local" | "boat" = "boat",
  rules = "",
  checks: readonly string[] = ['test ! -f "$HOME/unchecked"'],
): void {
  const text = `export default {
  gate: {
    command: () => ["true"],
    shards: 1,
    tests: () => false,
    times: "pstack/times.json",
    covers: () => false,
  },
  affected: { list: () => ["true"], run: () => ["true"] },
  lanes: [],
  checks: [],
  docs: { paths: /\\.md$/u, except: /^$/u, checked: () => ["true"] },
  small: { aside: /^tests\\//u, areas: /^[^/]+\\//u },
  risks: [],
  leakCheck: () => ["true"],
  knownFailures: "FAILURES.md",
  jobs: {
    counted: ["batch"],
    spending: ["batchrun"],
    apart: { name: "batch", kinds: ["batchrun", "batchlist"] },
  },
  card: { runner: ${JSON.stringify(runner)}, checks: ${JSON.stringify(checks)}, rules: ${JSON.stringify(rules)}, guides: "" },
  runners: {
    boat: {
      snapshot: "a-snapshot",
      environment: "jobs",
      checkout: ${JSON.stringify(CHECKOUT)},
      prelude: 'export TOOL_HOME="$HOME/.tool"',
      results: "JOB_OUT",
      clean: 'test ! -f "$BOAT_STATE/clean-fails"',
      warm: ["deps.lock"],
      setup: { script: "setup.sh", prepare: () => ["sh", "-c", "echo VERSION=1"] },
    },
  },
}
`
  writeFileSync(join(root, "pstack.config.ts"), text)
}

export function signIn(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  profile: unknown,
  secrets: Readonly<Record<string, string>>,
  name = PROFILE,
): void {
  const config = env.XDG_CONFIG_HOME
  if (config === undefined || env.PSTACK_SECRET_STORE !== "file") {
    throw new Error("a sign-in here needs a scratch XDG_CONFIG_HOME and PSTACK_SECRET_STORE=file")
  }
  mkdirSync(join(config, "pstack", "profiles"), { recursive: true })
  writeFileSync(join(config, "pstack", "profiles", `${name}.json`), JSON.stringify(profile))
  mkdirSync(join(root, ".git", "pstack"), { recursive: true })
  writeFileSync(join(root, ".git", "pstack", "sign-in.json"), JSON.stringify({ profile: name }))
  for (const [secret, value] of Object.entries(secrets)) {
    const set = spawnSync(
      process.execPath,
      ["run", PSTACK, "secret", "set", secret, "--profile", name, "--replace"],
      { cwd: root, env, input: value, encoding: "utf8" },
    )
    if (set.status !== 0) throw new Error(`secret set ${secret}: ${set.stdout}${set.stderr}`)
  }
}
