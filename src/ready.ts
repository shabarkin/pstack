import { join } from "node:path"

import { z } from "zod"

import { step } from "./step"

const boardSchema = z.looseObject({
  features: z.array(
    z.looseObject({
      name: z.string(),
      plan: z.boolean(),
      counts: z.object({ todo: z.number(), blocked: z.number(), done: z.number() }),
    }),
  ),
  lanes: z.array(z.string()),
  problems: z.array(z.looseObject({ kind: z.string(), subject: z.string(), message: z.string() })),
  cards: z.array(
    z.looseObject({
      id: z.string(),
      path: z.string(),
      feature: z.string().nullable(),
      title: z.string(),
      status: z.string(),
      kind: z.string(),
      touches: z.array(z.string()),
      source: z.string().nullable(),
      ready: z.boolean(),
      waiting_on: z.array(z.string()),
      waiting_on_screens: z.string().nullable(),
      claim: z
        .looseObject({ branch: z.string(), ahead: z.number().nullable(), merged: z.boolean() })
        .nullable(),
    }),
  ),
})
export type Board = z.infer<typeof boardSchema>
export type BoardCard = Board["cards"][number]

export async function readBoard(
  root: string,
  base = "main",
  screens: readonly string[] = [],
): Promise<Board> {
  const board = join(import.meta.dir, "board.ts")
  const pages = screens.flatMap((path) => ["--screens", path])
  const out = await step(
    "the board",
    ["bun", board, "--json", "--root", root, "--base", base, ...pages],
    { cwd: root, quiet: true },
  )
  return boardSchema.parse(JSON.parse(out))
}
