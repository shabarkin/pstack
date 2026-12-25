---
created: 2026-12-25
kind: feat
priority: high
touches: [src/integrate.ts, src/land.ts, src/push.ts, src/review-note.ts, skills/dev-build, skills/dev-lead]
depends_on: [a-script-picks-one-of-three-routes, a-repair-reruns-only-what-it-must]
source: .dev/features/lean/PLAN.md
---

# Finished branches join a queue, and one landing takes them all

## Problem

Each lead takes the merge lock and lands for itself, so finished work waits for one lock. A card that conflicts leaves the
batch and is reviewed again.

Two machines may land, and nothing they share says so: the merge lock, `gates.jsonl` and the review notes are each clone's
own. `land.ts: moveMain` moves the local `main` before it pushes, so when the other machine pushed first the push is
refused, the run is lost and the local `main` is left ahead.

## Builds on

- `src/integrate.ts: integrate`; `src/review-note.ts: passedBy`; `src/land.ts: land, trustedCards, moveMain`
- `src/push.ts: checkedPush`; `tests/land.test.ts`

## Proposed change

- `pstack queue add <branch>` pushes the reviewed tip to `queue/<id>` on origin, and the agent ends. No agent waits on a
  lock or polls for a merge.
- **One machine runs the queue**, the one whose lead folder says so; `pstack queue run` refuses elsewhere.
- It reads a tip's review from the card's `## Review` at that tip, since the notes may be on another machine.
- It merges all waiting branches, dependencies first, runs the lanes once, pushes `main` to origin and only then moves the
  local one. When origin's `main` moved by docs-only paths meanwhile, it merges that, runs the checks and pushes again.
  Any other move is the next run's base.
- On red, a card that alone touches what failed leaves the batch. Otherwise the batch is split in two. The rest lands.
- A card that left goes back to an agent with its failure. The same failure twice starts one diagnosis instead.
- A conflict goes to one agent: the card that owns the thing decides its shape, the other adapts, and both cards' tests run.

## Acceptance

1. Three finished branches land in one run of the lanes, and their agents have ended before it starts.
2. With one bad card in a batch of five, the other four land and the fifth has its failure in hand.
3. A branch built and reviewed on one machine lands from the other, and `queue run` on the first is refused.
4. A ledger commit pushed while the lanes run costs no second gate, and a refused push leaves the local `main` in place.
