#!/usr/bin/env bun
import { existsSync } from "node:fs"
import { join } from "node:path"

import { fail, script } from "./step"

const USAGE = "usage: pstack <script> [<arg>...], a script of its src/ that exports main"

await script(async () => {
  const name = process.argv[2] ?? ""
  const file = join(import.meta.dir, `${name}.ts`)
  if (!/^[a-z][a-z-]*$/u.test(name) || !existsSync(file)) fail(USAGE)
  const loaded: { readonly main?: () => Promise<void> } = await import(file)
  if (loaded.main === undefined) fail(USAGE)
  process.argv.splice(1, 2, file)
  await loaded.main()
})
