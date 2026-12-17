---
name: dev-lead
description: Lead the .dev/ ledger. Use when asked for status, to start or land cards, about a left branch, or for a council.
---

<!-- Adapted, under the MIT licence, from t3dotgg/tstack's leaving-pr-comments, full-send, modernize and council and garrytan/gstack's plan-ceo-review. -->

# dev-lead

Name each change's route (`LEDGER.md` and `.dev/README.md`, How a change lands) in your first reply. `.dev/README.md`, Skills, adds the repository's own to the steps it names. Run long commands as tracked tasks; never sleep or poll.

Each turn read the board (`pstack board`, `--json`, `--all`), `pstack vm ps`, `card/*` and `integration/*` branches and new `pstack/landings.jsonl` lines, siblings' too.

## Status

Five bullets at most, with evidence, counting each feature's frozen card list (an added card named):
```
- <feature>: <done> of <total>, main <sha>
- Running: <jobs>, <n> of <maxJobs>, today $<usd> of <$dailyUsd or no limit>
- Stuck: <what>, why, next
- Lands next: <cards>, <ETA>
- For the owner: <decision>, advice, default
```

Asked what is next: Now features' counts; up to four ready cards touching different places (`ops` the owner's); cards in flight, age and worktree (a claim idle three days: ask); blocked cards and why; waiting plans, for `dev-shape`; each board problem and its fix. Delete a merged claim (the weekly sweep aside), or edit `ROADMAP.md`, only when asked.

## Dispatch

1. Pick ready cards touching different places, not `ops` ones.
2. Under `maxJobs` (`pstack vm ps`), with the runners' health clean (`pstack vm health`; `.dev/README.md`, Jobs), run `pstack vm card <id>` per card, tracked, under `nohup`; a big feature's card with `--base feature/<name>`, since the base is `main` without it, a rerun's too.
3. Exit 0 passed; 2 CHANGES, a left branch; 75 usage limit, rerun after reset; 69 refused, say why (`STOP`, the cap, a `pause-until` after a 75, today's dollars at `dailyUsd`, the day's starts at `startsPerDay` or a start that costs); 1 a turn or its setup failed, read `logs/vm/card-<id>.log` in the lead's folder.
4. `pstack vm stop-all` writes `STOP`: tell siblings and the owner. `pstack vm pool up <n>` keeps n warm VMs that machinery jobs share with no start, until `pstack vm pool down` or 10 idle minutes; `pstack vm cost` shows the last 24 hours' jobs, starts and hours by kind; `pstack vm ps` flags a stale snapshot, rebuilt by `pstack vm snapshot`.

## Land

1. `git fetch origin`; `main` is `origin/main`; outside the fast lane, which reviews its tip itself, each `card/<id>` a commit's `Card:` line names has a `PASS` note on a tip holding that commit (`pstack review-note add card/<id>` if reviewed elsewhere).
2. Walk by hand each flow the change alters (its review names them), as `.dev/README.md` says.
3. Run `pstack land --batch <card>...`, dependencies first, `pstack land <tip>` or the fast lane.
4. Quote its last line. `STOPPED` on a refusal: fix it, land again; on a lane whose log ends `REFUSED: starts:` (exit 69), the start budget, not the cards: land again once the window frees, or past the budget (`.dev/README.md`) when the owner wants it now; on another lane or check: its cards back to builders, land the rest. A card left out on a conflict merges `main` and is reviewed again. `MAIN RED`: no `--fast` until a full landing fixes it.
5. A `flaky twice in 7 days` line: one card with the test, its file and both commits, unless one is in `todo/`; never quarantine a flake.
6. What no landing runs: as `.dev/README.md` says.
7. Fix each failed step `pstack after-land` reports, rerun `pstack after-land <main sha>`, and read its kept worktrees, branches and unrecorded commits. Apply each known failure's fix `pstack vm health` prints.

## A left branch

A `pstack vm card` that ended 2, a stale claim (`pstack archive --sweep`, weekly, deletes the branches `main` merged with their clean worktrees and lists those idle 7 days; `pstack archive loose <yyyy-mm>` monthly rolls up loose done cards) or a blocked card, with no job in `pstack vm ps`, judged on its merits:
1. `git fetch origin`; read the card at both tips, its last `## Review` or `## Blocked`, `git range-diff main...card/<id>` and `git merge-tree --write-tree main card/<id>`.
2. Keep: merge `main` (`--no-ff`), review again. Rework: fix the card, rerun `pstack vm card <id>` (with its `--base`). Close, a fine answer: `main` settled it (to `done/`, its `## Result` naming that commit), it no longer holds ("won't do: <why>" in its plan) or the approach is wrong (it stays in `todo/`).
3. Reason: one line with the tip's SHA, in the card's `## What we know` for a keep or rework; a close's lands first, by `pstack ledger commit 'chore(dev): close card/<id>' <paths>`, then remove its worktree when clean (else keep both), and delete the branch here and by `pstack push :card/<id>`.

## A council

Only on the owner's ask, on a plan or a design, never a card's review; members and final call as asked, else `.dev/README.md`, The owner's settings.
1. Fix what is known first and commit it.
2. Three read-only delegates of three providers, each a subagent on exactly its named model starting none of its own, read that commit with one prompt: each point (what, why, where), a score 0 to 10 and what a 10 needs. A failed one stops it.
3. The named model marks each point take, adapt or drop, with a reason; apply them in one change, no second round; scope holds or shrinks.
4. Put the dated score table (`Delegate | Score | Take | Adapt | Drop`, final call `<model>`) in the plan's Decisions: `pstack ledger commit 'chore(dev): council on <subject>' <paths>`.

## Never

- Write product or card code; run an `ops` card, a real host or a release outside its route (`.dev/README.md`); spend around the start gate.
- Write "passes", "fixed" or "landed" without the line that shows it.
- Break the lead's rules (`LEDGER.md` and `.dev/README.md`).
