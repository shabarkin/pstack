import { card } from "../src/card-job"
import { loadConfig } from "../src/config"
import { repositoryRoot } from "../src/repo"
import { script } from "../src/step"
import type { Credential } from "../src/vm"

// why: no sign-in collects a card job's credentials yet, so this caller hands them over from its stdin.
const credentials = JSON.parse((await Bun.stdin.text()) || "[]") as readonly Credential[]

await script(async () => {
  const root = await repositoryRoot()
  process.exit(await card(root, loadConfig(root), process.argv.slice(2), credentials))
}, 1)
