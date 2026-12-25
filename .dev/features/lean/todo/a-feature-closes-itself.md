---
created: 2026-12-25
kind: feat
priority: high
touches: [src/archive.ts, src/ledger.ts, src/board.ts, skills/dev-shape]
depends_on: []
source: .dev/features/lean/PLAN.md
---

# A feature closes itself once its remaining cards are done or dropped

## Problem

`archive.ts: verdicts` keeps a feature open while any card is in `todo/` or `blocked/`, and there is no way to say "we will
not do this one". Archiving also runs only after a landing, so a feature whose last change is a dropped card waits for an
unrelated one.

## Builds on

- `src/archive.ts: verdicts, archiveFeatures`; `src/ledger.ts: ledgerCommit`
- `tests/archive.test.ts`

## Proposed change

- `pstack ledger drop <id> "<why>"` removes the card and writes its line under the plan's Won't do. It refuses while
  another open card depends on it, naming that card.
- Every ledger commit and landing archives each feature whose cards are all done or dropped, one with only dropped cards
  too.
- An `ops` card that is a feature's last moves to the loose cards, so it is not lost and holds nothing.
- `dev-shape` writes no final-test, sign-off or cleanup card: that is an exit criterion.

## Acceptance

1. Dropping the last open card of a feature archives it in the same command, with the reason in its history.
2. A feature whose last card is `ops` is archived, and the card shows on the board as loose.
3. Dropping a card another one needs changes nothing and names that card.
