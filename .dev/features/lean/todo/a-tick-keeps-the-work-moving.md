---
created: 2026-12-25
kind: feat
priority: high
touches: [src/pstack.ts, src/jobs.ts, src/vm-ops.ts, src/config.ts, skills/dev-lead]
depends_on: [the-board-offers-every-card-that-can-start, a-queue-lands-finished-branches]
source: .dev/features/lean/PLAN.md
---

# A scheduled tick keeps approved work moving and calls the owner only when needed

## Problem

When a lead ends, meets a usage limit or loses the network, work stops until the owner writes. `vm-card.sh` exits 75 at a
usage limit and the runner writes `pause-until`, but nothing starts the card again.

## Builds on

- `src/jobs.ts: readLimits, capped`; `src/vm-ops.ts` (`STOP`, `ps`)
- `tests/start-gate.test.ts`

## Proposed change

`pstack tick`, a script with no model, runs from the scheduler of the machine that runs the queue, once at a time:

1. `STOP` present: nothing.
2. A dead or paused job: start it again from its last commit, once; the second time it is stuck. A usage limit pauses only
   that sign-in's jobs, and no job moves to a model its card or the owner did not name.
3. The queue has branches: run it.
4. Free slots: start the cards the board offers, of features the owner approved.
5. Write `status.md`: done, running, stuck and why, next, the day's spend, what needs the owner.

It starts an agent only for a diagnosis or a conflict. It alerts, through a command the config names, for the owner's
decisions and for the same failure twice, once each.

## Acceptance

1. A card job killed mid-build runs again from its last commit with no message from the owner.
2. A usage limit resumes after its reset, and the other sign-ins' jobs never stopped.
3. Two ticks at once start each job once.
4. A repeated failure sends one alert, not one a tick.
