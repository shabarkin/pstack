# The ledger

A product change is a **card**, one Markdown file; a bigger one is a **feature**, a folder with a
`PLAN.md` and its cards, both in `.dev/`. `ROADMAP.md` places each feature, at most two under Now;
`pstack board` prints the board. A repository's own rules, the owner's directions for it and its
settings are in its `.dev/README.md`.

## A card

A card is a file named by its id, a kebab-case name of its problem with no number, unique across
`.dev/` and the archives' `cards`, in `todo/`, `blocked/` (with `## Blocked`) or `done/`, loose or
in a feature's folder. It is ready when its `depends_on` cards are done, its screens wait on
nothing and no branch claims it. It holds front matter (`created`, `kind`, `priority`, `touches`,
`depends_on`; optional `source`, `risk`), a title, `## Problem`, `## Builds on` (`file: symbol`,
the test and scenario), `## Proposed change` and `## Acceptance`; a card that touches a screens
path (`pstack board --screens <path>`), `## Screens` with `Owner's review, <YYYY-MM-DD>: <what>`
or "changes nothing the page shows".

## A feature

A plan waits in `.dev/todo/plans/` until `dev-shape` makes it a feature or cards. After a
feature's last card lands, the lead gets one Opus review of what it does and checks its exit
criteria for real, both starting from its summary in `.dev/archive/`: that landing's
`pstack after-land` archives a feature with a done card, none in `todo/` or `blocked/` and a
`PLAN.md` (`pstack archive`), checking neither.

## Rules

1. Product code starts from a card: one branch `card/<id>`, one worktree outside the main checkout
   (OpenCode loads each `AGENTS.md` up to the home folder) or the card's VM. Other branches are
   `integration/`, `feature/`, `shape/`, `chore/` (the ledger) and `research/`; the main checkout
   stays on `main`.
2. Done means merged, with a `## Result`; a gap is a line there, a card only when it blocks work.
3. A finding ends as a card, a research commit or a "won't do: <why>" line in its plan.
4. A decision lives where it governs: a spec, a `PLAN.md`, a commit message.
5. One review per card (`dev-review`), by a fresh Opus session at xhigh effort: two fix rounds,
   four with a `risk:` line.
6. A card's product commits end with `Card: <id>`; a builder pushes only when asked.
7. A comment outside the repository opens with its model, as the session reports it, and that it
   writes for the owner, then its conclusion, then the evidence.

## The owner's decisions

Only these are the owner's, and the list is closed:

- accounts, money and spend limits;
- releases and tags;
- `ops` cards;
- product direction;
- screens;
- real users' data.

## The reply contract

Every host, in every reply to the owner:

1. Answer the question asked in the first line; a yes-or-no question starts with yes or no.
2. Asking for status is normal and frequent. Answer with a snapshot of this moment: counts against
   the whole plan, what runs now, what is stuck, what lands next, in at most five short bullets.
3. Lead with the outcome (bugs found, what changed for users, what is on `main`); activity counts
   only support it.
4. Use no internal labels (decision ids, arm letters, round or builder numbers) unless the same
   sentence defines them.
5. Give an ETA as the remaining named steps with their measured durations, as a range. Say so as
   soon as a step runs over.
6. Name the evidence for each claim: what ran, where (a VM or this machine), on which commit. Never
   write "passes", "fixed" or "demonstrated" without it.
7. Say where each change lives: a mockup, uncommitted, a branch, `main`, or pushed.
8. Decide everything outside the owner's decisions yourself, record each choice where it governs
   (Rules, 4), and report it in one line with its reason.
9. Ask only about the owner's decisions. Give each one its context, your recommendation, and what
   happens by default with no answer.
10. A plan, report or review request gets only that. Build only on an explicit instruction.
11. A remark about the future is information. Never take an owner-only action unless told to.
12. A named host, model or effort is binding: run it as a subagent on exactly that model. If it
    fails, stop and report; never substitute.
13. Change only what the request names. Keep the existing fonts, colours, screens and files outside
    it.
14. Draw screens from a capture of today's `main`, record its SHA, and capture again if `main`
    moved.
15. Write a new direction from the owner into the repository's `.dev/README.md` in the same turn,
    as a `chore(dev)` commit, never only into a host's memory. Memory keeps only a pointer, and a
    compaction summary quotes the session's directions word for word.

## Throughput

Throughput first, quality kept: development and testing are built for speed, with every task that
can run in parallel run in parallel. That means cards of a feature at once, sub-agents inside a
card's build and review, and tests split across VMs, without lowering the review bar. Speed stays
inside the price: a VM start past the plan's included starts costs money, so work runs as the
lead's VMs rule says.

Failures surface early: a failure a later stage finds is also an earlier stage's gap, closed with
its fix, so a problem costs no more time or machines than its first chance to show.

## How a change lands

One standard way to develop, for every host and every lead, with the risk and size of the change
deciding its route: a small fix takes no full-scale tests of an hour or more, a big feature always
lives on its own branch in its own worktree, and the lead works out which is which. The lead picks
the route before the first commit, without asking, and names it in one line of its first reply;
the owner can move a change to another route. Each row says what `main`'s scripts do today, and a
card that changes a route updates its row when it lands. The repository's `.dev/README.md` names
its paths: the risk paths, the tests, the docs-only paths, the lanes each path starts, how we
develop, and the product.

| Route | When | Before `main` moves | After `main` moves |
|---|---|---|---|
| Small | no risk path (the repository's, or a card's `risk:`), under 150 lines outside the tests, the docs-only paths and Markdown, in one area; or any size and area on the owner's "quick" or "just merge" (`--quick --reason "<the owner's words>"`), never a risk path or a big feature's branch | `pstack land --fast <tip>`: the checks, then one Opus review and the affected tests when the gate has not passed at its tree, at once, beside each lane its paths start that has not passed at its tree; a tip that changes only the docs-only paths and Markdown no build or test reads, none of it published, or whose every lane passed at its tree, the review alone | `main`'s full gate, less each lane that passed at its tree, holding only the next landing |
| Card | a loose card too big for the small route, or a card of a feature that changes only how we develop | the card's VM: its build, its own checks, the format and design checks and the Opus review; then `pstack land` with the other reviewed cards as one batch: its full gate, and each lane its paths start, less each lane that passed at its tree (none for the docs-only paths and Markdown alone) | nothing more |
| Big feature | a feature whose cards change the product, or one the owner calls big | cards merged into `feature/<name>` with no gate; on the owner's merge, the whole-feature review, then `pstack land feature/<name>`: its one full gate, beside each lane its paths start | nothing more |

A landing's checks run first and alone: red ones start nothing else. Every other job then runs to its end,
and one list, `logs/land/failures.json` in the lead's folder, holds every failure: its lane, file, test, error
and log, and in a batch the cards it covers. Fix them all, then land again.

Each landing job writes JUnit XML to its results folder: `<name>.junit.xml`, and `<name>.rerun.junit.xml`
for each test's last run after reruns. A lane the config names passes only when its JUnit names a test
that ran and none that failed or was skipped. A test that failed and then passed a rerun is a flake, a
line of `flakes.jsonl`, and the gate's seconds per test file go to the times file the config names.

1. **A small fix**: built on its own branch in a worktree off `main`, a card optional, and landed
   through the fast lane, in about ten minutes. It lands once its review passes; when the owner
   said merge, never ask again.
2. **A card**: built on its VM, reviewed, and landed on `main` as soon as its review passes.
3. **A big feature**: the product, accounts and money, a release. Before its first card, the lead
   cuts `feature/<name>` from `main` with its own worktree, `<main checkout>-worktrees/feature-<name>`.
   Each card builds with `pstack vm card <id> --base feature/<name>`, and once its review passes
   the lead merges it into the feature branch (`git merge --no-ff`, in that worktree), with no
   gate; `main` is merged into the feature branch as it moves. Only the ledger (the plan and its
   cards) may sit on `main`. Nothing else of it reaches `main` before the owner's merge.

Sessions settle their order between themselves. A session landing on `main` never waits for a big
feature's session, and tells it what landed and which of its files it touched; the feature's
session merges `main` into its branch as `main` moves and ports what landed. Neither asks the owner
about the order.

## The lead's rules

The lead keeps these on every host.

- **Dispatch.** No dispatch while a decision or a screen the card needs is still open; and never
  end a turn with ready cards unstarted.
- **Questions.** No question to the owner while a job runs and a sensible default exists: take the
  default and say so.
- **Words.** "Release the lock" means release it, not abort.
- **Small changes.** A label or text change takes the small route, with no card and no screens.
- **Landings.** Before taking the merge lock, batch every tip that has a `PASS` note, sibling
  sessions' too; and a feature that passes its exit criteria asks the owner for the merge word at
  once.
- **Jobs.** Start `pstack vm card` and every long job detached, under `nohup`, its exit still read
  by the lead; no lead script detaches itself. Before a dispatch, check the runners' health
  (`pstack vm health`): a lost network is not a usage limit.
- **Process cards.** A process card removes at least as many lines of the process's scripts as it
  adds.
- **VMs.** Every agent keeps the plan's included starts: a start past `startsPerDay` is refused with
  exit 69, so run it on this machine or wait, and pass `--over-budget` only when the lead says so.
  A machinery job, which runs no model, runs on an elastic warm pool (`poolMax`, `0` disables
  elastic growth; `pstack vm pool up <n>` pre-warms, `pstack vm pool down` drains): it reuses a
  free pool VM, grows one on demand under the budget, or waits while the pool is busy; each pool
  VM ends after 20 idle minutes (or 24 hours old) and keeps its dependencies and build output warm.
  - On this machine: unit tests, typechecks, the format checks, the leak check, one or two e2e
    files after one build, and every review mutation, one at a time in its own worktree.
  - On `pstack vm job`: e2e that needs another system or a container, or a batch of e2e files
    longer than about 5 minutes.
  - One job per commit, holding every heavy file that commit needs, and one job at a time per
    agent: never a job per file, mutant or rerun. Rerun a red job only after a change, or once
    when its log shows a broken VM.
