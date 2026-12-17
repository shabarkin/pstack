import { appendFileSync, existsSync } from "node:fs"
import { join } from "node:path"

import { type Adapter, cli as afterLand } from "../src/after-land"
import { cli as archive } from "../src/archive"
import { loadConfig } from "../src/config"
import { cli as land } from "../src/land"
import { cli as ledger } from "../src/ledger"
import { checkedPush } from "../src/push"
import { repositoryRoot } from "../src/repo"
import { fail, script } from "../src/step"

const state = process.env.ADAPTER_STATE ?? ""
const note = (name: string, line: string) => appendFileSync(join(state, name), `${line}\n`)

const adapter: Adapter = {
  async check(_root, tip, ref) {
    note("checks", `${ref} ${tip}`)
    if (existsSync(join(state, "refuse"))) fail(`the check refuses ${ref}`)
  },
  async deleteVm(name) {
    note("vms", name)
    return []
  },
  hook: ["sh", join(state, "hook.sh")],
}

const scripts: Readonly<Record<string, () => Promise<void>>> = {
  ledger: () => ledger(adapter.check),
  archive: () => archive(adapter.check),
  "after-land": () => afterLand(adapter),
  push: async () => checkedPush(await repositoryRoot(), adapter.check, process.argv.slice(2)),
  land: async () =>
    land({
      config: loadConfig(await repositoryRoot()),
      runner: {
        command: [process.execPath, join(import.meta.dir, "runner.ts")],
        inbox: "../in",
        review: join(state, "review.sh"),
        parallel: true,
      },
      check: adapter.check,
      ready: async () => {},
      known: () => {},
      after: async (_root, landed) => note("landed", landed),
    }),
}

const [name = ""] = process.argv.splice(2, 1)
await script(
  scripts[name] ?? (async () => fail("usage: adapter.ts ledger|archive|after-land|push|land")),
)
