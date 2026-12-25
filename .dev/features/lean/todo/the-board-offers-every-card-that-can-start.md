---
created: 2026-12-25
kind: feat
priority: high
touches: [src/board.ts, src/jobs.ts, skills/dev-shape, skills/dev-lead]
depends_on: []
source: .dev/features/lean/PLAN.md
---

# The board offers every card that can start, and says why the others wait

## Problem

The board offers at most four cards (`board.ts: LANES`), treats two cards that name one folder as a collision, and lets a
claim hold its folders for ever. Most cards that share a folder never touch the same file, and two cards that define one
concept in different files are not seen at all.

## Builds on

- `src/board.ts: LANES, lanes, overlaps, flying, claims`; `src/jobs.ts: readLimits, capped`
- `tests/board.test.ts`

## Proposed change

- The board offers as many cards as there are free job slots. `maxJobs` defaults to 30, and `limits.json` wins over it.
- A card may name what it `owns` (a record, an interface, a screen) and `uses`. Two cards that own one thing do not run
  together. A user of it waits for its owner's card only. A shared file or folder is a warning.
- A claim with no commit for three days and no running job holds nothing, and is listed for the lead.
- Each ready card not offered says why, in one line.
- `dev-shape` compares a new topic with all active work, unmerged branches too, and labels each pair: independent, agree
  the contract first, build against a fake, wait for evidence, or the same topic. The owner sees only the last two.

## Acceptance

1. With more ready cards than free slots, the board offers as many as there are slots, none owning what an active card owns.
2. Two cards that share a folder are both offered; two that own one record are not, and the board names the record.
3. A three-day-old claim with no job holds back no card.
