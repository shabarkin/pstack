---
created: 2026-12-25
kind: feat
priority: high
touches: [src/main-gate.ts, src/land.ts, src/lanes.ts, src/config.ts]
depends_on: []
source: .dev/features/lean/PLAN.md
---

# A repair reruns only what failed and what it affects

## Problem

A one-line fix of a test is a new tree, so `main-gate.ts: passedLanes` finds no passed gate and every shard runs again.

## Builds on

- `src/main-gate.ts: passedLanes, writeLanes`; `src/lanes.ts: lanes, ownTests`
- `tests/land.test.ts`

## Proposed change

- A landing records each test file that passed, with its tree. A repair is the diff from that tree to the new one, what
  `main` brought in the meantime included.
- **Only test files changed**: the failed files and those edited run, and the rest stand in. A changed test helper is
  not a test file, so it runs the full gate.
- **Anything else changed**: the full gate, or the small route when the whole landing qualifies for it.
- A gate that cannot run a list of files says so in its config, and always runs whole.

## Acceptance

1. After one red test, a fix to that test alone runs that file and lands with no other.
2. A repair that touches one line of product code, or whose `main` moved in product code, runs the full gate.
3. A test file whose run died, or that flaked, never stands in.
