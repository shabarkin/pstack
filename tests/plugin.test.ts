import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { z } from "zod"

const ROOT = resolve(import.meta.dir, "..")
const ROLES = ["dev-build", "dev-lead", "dev-review", "dev-shape"]

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u)
const text = z.string().min(1)
const person = z.strictObject({ name: text, email: text.optional(), url: text.optional() })
const pluginFields = {
  name: id,
  displayName: text.optional(),
  version: text.optional(),
  description: text.optional(),
  author: person.optional(),
  homepage: text.optional(),
  repository: text.optional(),
  license: text.optional(),
  keywords: z.array(text).optional(),
}
const claudeCodePlugin = z.strictObject(pluginFields)
const claudeCodeMarketplace = z.strictObject({
  $schema: text.optional(),
  name: id,
  description: text.optional(),
  version: text.optional(),
  owner: person,
  plugins: z
    .array(
      z.strictObject({
        ...pluginFields,
        source: text.refine(
          (path) => path.startsWith("./") && !path.split("/").includes(".."),
          "a relative source starts with ./ and has no .. part",
        ),
        category: text.optional(),
        tags: z.array(text).optional(),
        strict: z.boolean().optional(),
      }),
    )
    .min(1),
})

const manifest = (name: string): unknown =>
  JSON.parse(readFileSync(join(ROOT, ".claude-plugin", name), "utf8"))

test("pstack's plugin.json and marketplace.json hold only Claude Code's manifest fields, and the marketplace's one plugin is this folder, which ships the four skills", () => {
  const plugin = claudeCodePlugin.parse(manifest("plugin.json"))
  const marketplace = claudeCodeMarketplace.parse(manifest("marketplace.json"))
  expect(marketplace.plugins.map(({ name }) => name)).toEqual([plugin.name])
  expect(marketplace.plugins.map(({ source }) => resolve(ROOT, source))).toEqual([ROOT])
  const skills = readdirSync(join(ROOT, "skills")).sort()
  expect(skills).toEqual(ROLES)
  for (const role of skills) expect(existsSync(join(ROOT, "skills", role, "SKILL.md"))).toBe(true)
})
