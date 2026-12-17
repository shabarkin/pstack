import { writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const PSTACK = resolve(import.meta.dir, "..", "src", "pstack.ts")
export const CHECKOUT = "service"
export const POOL = "pool-a-snapshot-default-"

export async function waitFor(ready: () => boolean, what: string, ms = 30_000): Promise<void> {
  for (const until = Date.now() + ms; !ready(); await Bun.sleep(40)) {
    if (Date.now() > until) throw new Error(`no ${what} within ${ms / 1000} s`)
  }
}

export function writeConfig(root: string, runner: "local" | "boat" = "boat", rules = ""): void {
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
  card: { runner: ${JSON.stringify(runner)}, checks: ['test ! -f "$HOME/unchecked"'], rules: ${JSON.stringify(rules)}, guides: "" },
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
      hub: {
        url: ["sh", "-c", 'printf %s "$HUB_URL"'],
        join: ({ vm, name }) => ["sh", "-c", 'echo "$0 $1" >> "$BOAT_STATE/hub-joins"', vm, name],
        probe: "/health",
        answers: 401,
      },
    },
  },
}
`
  writeFileSync(join(root, "pstack.config.ts"), text)
}
