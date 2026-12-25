---
created: 2026-12-25
kind: feat
priority: high
touches: [src/land.ts, src/config.ts, LEDGER.md]
depends_on: [the-process-fits-on-a-page]
source: .dev/features/lean/PLAN.md
---

# A script picks one of three routes from the change itself

## Problem

Agents work out the route from a table. Small means under 150 lines in one area, so a small fix that crosses two folders
takes the full route. `land.ts: trustedCards` checks only commits that name a card, so on the full route a commit with no
`Card:` line lands with no review.

## Builds on

- `src/land.ts: fastRoute, riskPaths, trustedCards, FAST_LINES`
- `tests/land.test.ts`

## Proposed change

`pstack land` prints and takes one route:

- **Small**: no risk path and no contract path (a list in the config), up to 400 code lines. No card. One review and the
  affected tests.
- **Normal**: the rest. A card, one review and one round of fixes, then the full gate.
- **Risky**: a risk path. The contract is agreed before the build, and the owner says merge.

Every commit that lands is under a passing review, by its card or by its tip. A big feature is normal cards that reach
`main` one by one, switched off until it is ready.

## Acceptance

1. A two-folder fix with no contract change takes the small route; the same fix with a line in a risk path is risky.
2. A tip with an unreviewed commit and no `Card:` line is refused, by name.
3. `LEDGER.md` names no fourth route, and no manual choice but the owner's "quick".
