---
name: dev-shape
description: Turn work into cards of the .dev/ ledger (an idea, a plan in .dev/todo/plans/, a report, found work) and draw a card's screens. Use to plan, break down, triage or file work.
---

# dev-shape

Read `.dev/README.md` (take its test of what is no card; its Skills section adds the repository's own to the steps it names), `LEDGER.md`, `ROADMAP.md` and `pstack board --json --all`. An open question of the owner's blocks shaping; a process change is walked by hand once. A feature's card list freezes when it starts: an item joins only by replacing one, or as a gap that blocks other work, named in status as added.

1. **Find the home**: a feature (a plan and three cards or more) or a loose card in `.dev/todo/`.
2. **No duplicate**: search each `todo/`, `blocked/`, `done/` and `.dev/archive/`; extend a card.
3. **Check each claim** at `main`'s tip; one that no longer holds is "won't do: <why>" in the plan.
4. **Split** into at most 10 cards, each one behavioural change of about a day. A mechanism two cards need is a card first; cards sharing a busy file get a merge order. A wide graph, not a chain: a `depends_on` names only a mechanism the card truly uses. **Weigh every aspect**: architecture, infrastructure, product design, user experience, performance, security, tests and docs; the plan, or a loose card's `## Proposed change`, says which it touches and how.
5. **Builds on**: each file to edit with its symbols, the test and scenario to extend (`git grep`).
6. **Acceptance**: 3 to 5 lines, each shown by a scenario, a command or a measurement; a spec or users' page only when the card changes that contract.
7. **Screens**: for a card touching a screens path, shot as `.dev/README.md` says, `main`'s SHA in the screens' `README.md`, in the feature's `screens/` (`.dev/screens/` for a loose card). Two options beside the last approved screen, each difference marked, checked against `.dev/README.md` before the owner reviews them.
8. **A plan**: `PLAN.md` holds Goal, Non-goals, Decisions (dated, who decided), Exit criteria, Cards, Merge order, Progress, Open questions; a plan from `todo/plans/` is `git mv`d to it, or for loose cards deleted, each card's `source:` naming it. A new feature goes under Next in `ROADMAP.md` unless the owner says.
9. **Commit** `chore(dev): <what was shaped>` once the board shows no new problem, on the card's branch when shaping inside a card.
10. **Retro**: each direction of the owner's is in `.dev/README.md`, Working with the owner, from its own turn (reply rule 15); work it asks for is a card.
