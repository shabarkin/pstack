import { existsSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import { fail } from "./step"

export const CONFIG_FILE = "pstack.config.ts"
export const VM_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u

const argv = z.array(z.string().min(1)).min(1).readonly()
const commit = z.string().min(1)
const shard = z.string().min(1).optional()
const words = z.array(z.string()).readonly()
const paths = z.instanceof(RegExp)
const name = z.string().min(1)
const kind = z.string().regex(/^[a-z][a-z0-9]*$/u)
const kinds = z.array(kind).readonly()
const atMain = z.function({
  input: [z.strictObject({ root: name, main: commit })],
  output: paths,
})

const command = <Facts extends z.core.$ZodShape>(facts: Facts) =>
  z.function({ input: [z.strictObject(facts)], output: argv })

const boatSchema = z.strictObject({
  snapshot: z.string().regex(VM_NAME),
  environment: name.optional(),
  checkout: name.refine((folder) => folder !== "job", "job is the runner's own folder, ~/job"),
  prelude: z.string().default(""),
  results: name.default("PSTACK_OUT"),
  clean: z.string().default(""),
  warm: words.default([]),
  snapshotType: name.default("default"),
  setup: z.strictObject({ script: name, prepare: command({ out: name, main: commit }) }).optional(),
})

export type Boat = z.infer<typeof boatSchema>

const configSchema = z.strictObject({
  gate: z.strictObject({
    command: command({
      main: commit,
      tip: commit,
      affected: words,
      own: words,
      shard,
      times: name.optional(),
    }),
    only: command({ main: commit, tip: commit, files: words, own: words }).optional(),
    shards: z.int().positive(),
    tests: z.function({ input: [z.string()], output: z.boolean() }),
    times: name,
    covers: z.function({ input: [z.string(), z.string()], output: z.boolean() }),
  }),
  affected: z.strictObject({
    list: command({ main: commit, tip: commit }),
    run: command({ main: commit, shard }),
  }),
  lanes: z.array(z.strictObject({ name, command: argv, paths })).readonly(),
  checks: z
    .array(z.strictObject({ commands: z.array(name).min(1).readonly(), paths: paths.optional() }))
    .readonly(),
  docs: z.strictObject({ paths, except: paths, checked: command({ tip: commit, paths: words }) }),
  small: z.strictObject({ aside: paths, areas: paths }),
  risks: z.array(z.strictObject({ name, paths: z.union([paths, atMain]) })).readonly(),
  leakCheck: command({ revisions: words }),
  knownFailures: name,
  jobs: z
    .strictObject({
      counted: kinds,
      spending: kinds,
      apart: z.strictObject({ name: kind, kinds }).optional(),
    })
    .optional(),
  card: z.strictObject({
    runner: z.enum(["local", "boat"]),
    checks: z.array(name).readonly(),
    rules: z.string(),
    guides: z.string(),
  }),
  runners: z.strictObject({ boat: boatSchema.optional() }),
})

export type Config = z.infer<typeof configSchema>

export function boatOf(config: Config): Boat {
  return config.runners.boat ?? fail(`${CONFIG_FILE} sets no runners.boat`)
}

export function loadConfig(root: string): Config {
  const file = join(root, CONFIG_FILE)
  if (!existsSync(file)) fail(`no ${CONFIG_FILE} at ${root}; next: pstack init`)
  const loaded = configSchema.safeParse((require(file) as { readonly default?: unknown }).default)
  if (!loaded.success) {
    const keys = loaded.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    fail(`${file}: ${keys.join("; ")}`)
  }
  return loaded.data
}
