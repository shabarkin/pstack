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

## Result

`src/repairs.ts` keeps, for the last ten red gates, the test files that passed (`red-gates.json` in the lead's folder). A
full landing whose tip differs from one of them in test files and docs-only paths alone runs `gate.only` on the rest. The
key is optional, so a repository without it runs whole gates as before. pstack's own config sets it.

- Scenarios in `tests/land.test.ts`: the repair, a product line, a flaked file, a second repair, a red gate that names no
  failure, and the review's three. Each rule was removed once and its scenario failed.
- The whole suite after the review's fixes: 171 pass, 1 skipped, 0 fail.
- Gap: a repair runs its files in one job, with no shards. A fast landing's later gate on `main` always runs whole.

## Review

2026-12-25, a fresh Opus session, at ec3c807, REVIEW-VERDICT: CHANGES

- blocking: a file that breaks outside any test reads as passed in Bun's JUnit, so a red suite could land. Fixed: such a
  job proves no file.
- should: a failed file that `gate.tests` does not match was never run again. Fixed: such a gate proves no file.
- should: a pass in one job hid a failure of the same file in another. Fixed: failures are taken over all jobs first.

Each was reproduced as a failing scenario before its fix. The fixes had no second review.
