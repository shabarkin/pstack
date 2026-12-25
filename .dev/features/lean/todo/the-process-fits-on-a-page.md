---
created: 2026-12-25
kind: refactor
priority: high
touches: [LEDGER.md, skills, templates]
depends_on: []
source: .dev/features/lean/PLAN.md
---

# The process fits on a page, and each rule has one home

## Problem

`LEDGER.md` and the four skills are long, and every agent reads part of them. Some rules are in two places and disagree,
and some are broken often without harm.

## Builds on

- `LEDGER.md`: The reply contract, How a change lands, The lead's rules
- `skills/dev-lead/SKILL.md`: Dispatch, Land

## Proposed change

Put each rule to one test. Code can enforce it and it prevents a real loss: keep it in code, with at most a line of text.
It needs judgement: one sentence, in one place. Agents break it without harm, or it only serves another rule: delete it. A
number lives in `limits.json` or the code, never in prose. Delete the limit of two features under Now
(`board.ts: NOW_LIMIT`).

## Acceptance

1. `LEDGER.md` and the skills hold at most 3,000 words together (`wc -w`), and no rule is in two of them.
2. The commit lists each deleted rule with its reason, in one line each.
3. An agent given only a card and the new text builds, reviews and lands one small card, with no question about the process.
