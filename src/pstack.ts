#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { fail, script } from "./step"

const HELP: ReadonlySet<string> = new Set(["--help", "-h", "help"])
const MAIN = /^export (?:async )?function main\(/mu

const commands = (): readonly string[] =>
  readdirSync(import.meta.dir)
    .filter(
      (file) =>
        file.endsWith(".ts") && MAIN.test(readFileSync(join(import.meta.dir, file), "utf8")),
    )
    .map((file) => file.slice(0, -3))
    .sort()

const usage = (): string => `usage: pstack <command> [<arg>...]\ncommands: ${commands().join(", ")}`

await script(async () => {
  const name = process.argv[2] ?? ""
  if (HELP.has(name)) return console.log(usage())
  const file = join(import.meta.dir, `${name}.ts`)
  if (!/^[a-z][a-z-]*$/u.test(name) || !existsSync(file)) fail(usage())
  const loaded: { readonly main?: () => Promise<void> } = await import(file)
  if (loaded.main === undefined) fail(usage())
  process.argv.splice(1, 2, file)
  await loaded.main()
})
