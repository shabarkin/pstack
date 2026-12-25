# Lean: less process, more parallel work, no restart from zero

## Goal

An approved goal reaches `main` without the owner steering it. A failure costs its own fix, not another whole run. What is
in `.dev/` is live work only.

## Decisions

1. Small and normal changes merge without asking once their review and tests pass. Risk paths, screens, releases, money
   and product direction stay the owner's.
2. A dropped card never holds a feature open. Checking a feature is its exit criteria, run by the lead, never a card.
3. Every lane runs to its end; only the checks stop the rest. A machine's minutes cost less than another attempt.
4. A repair of tests alone reruns those tests. A repair of product code runs the full gate, or the small route when it
   qualifies: a map of affected tests cannot prove that a product change leaves a test alone.
5. One flake rule in every lane: a test that passes a rerun does not stop the change, and the second time in 7 days it
   gets a fix card. A test file the change adds or edits is never excused.
6. A big feature may reach `main` card by card, switched off until it is ready.
7. Git holds the past. A closed feature leaves one line in the tree. A decision that still governs lives in the guide it
   governs, never in an old plan.
8. This feature replaces rules, it does not add them.

## Exit criteria

- Most landings land on their first attempt.
- A normal card reaches `main` within an hour of its passing review, at the median.
- No landing runs the full gate again after a repair that touches tests alone.
- No feature with only dropped or done cards is outside the archive.
- The owner is asked only for what decision 1 leaves them.

## Merge order

`a-repair-reruns-only-what-it-must`, `a-flaky-test-files-its-own-card`, `the-process-fits-on-a-page`,
`a-feature-closes-itself` and `the-board-offers-every-card-that-can-start` start at once. Then `a-script-picks-one-of-three-routes` and
`the-ledger-holds-only-live-work`, then `a-queue-lands-finished-branches`, then `a-tick-keeps-the-work-moving`.

Built before this plan moved here: a landing runs its checks first, its lanes to the end, and lists every failure; the
gate is told the change's own test files.
