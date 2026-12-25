---
created: 2026-12-25
kind: feat
priority: medium
touches: [src/flakes.ts, src/land.ts, src/ledger.ts]
depends_on: []
source: .dev/features/lean/PLAN.md
---

# A test that flakes twice in a week files its own fix card

## Problem

The second flake of a test within 7 days only prints a line that asks for a card, which nobody is sure to file.

## Builds on

- `src/flakes.ts: recordFlakes`; `src/ledger.ts: ledgerCommit`
- `tests/land.test.ts`

## Proposed change

The second flake of a test within 7 days files one card in `todo/`, naming the test, its file and both commits, unless an
open card names that test. A landing holds the merge lock and must not see `main` move under it, so the card is committed
once the landing has ended, landed or stopped.

## Acceptance

1. A second flake within 7 days leaves one card in `todo/` on `main`, and a third adds none.
2. The landing that saw it lands the tip it tested.
