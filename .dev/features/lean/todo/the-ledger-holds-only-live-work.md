---
created: 2026-12-25
kind: refactor
priority: medium
touches: [src/archive.ts, src/board.ts, skills/dev-build, LEDGER.md]
depends_on: [a-feature-closes-itself]
source: .dev/features/lean/PLAN.md
---

# The ledger holds only live work, and nobody has to tidy it

## Problem

Archives, old plans and old cards sit beside today's with nothing to say they are out of date. An agent that follows a
link into an old plan reads decisions since reversed.

## Builds on

- `src/archive.ts: move, cut, rollUpLoose, sweep`; `src/board.ts: readArchive, readCards`
- `tests/archive.test.ts`

## Proposed change

- **The past is in git.** A closed feature or card leaves one line in `.dev/archive.jsonl`: its id, date, reason and last
  commit, which `git show` reads. A repository's older archive files are read until it converts them.
- **Cards expire.** A loose card or waiting plan untouched for 30 days is checked once against `main` by one read-only
  agent: still true, it is refreshed; fixed or moot, it is dropped with the reason. One it cannot decide is listed for the
  lead. A card waiting on the owner is never dropped.
- **A card is checked when it is taken.** The board marks a card whose named files changed since it was written, and its
  builder rechecks the problem before any code.
- **One order of truth**, in `LEDGER.md`: the code and its tests, then the specs and guides, then the card being built.

## Acceptance

1. `.dev/` holds no closed feature's plan or cards, and every old card id still resolves as a done dependency.
2. A 31-day-old card whose problem is fixed is dropped with the commit that fixed it; one that still holds stays.
