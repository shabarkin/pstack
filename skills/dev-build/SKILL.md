---
name: dev-build
description: Build a card of the .dev/ ledger to its Result. Use when asked to build, implement or fix a card.
---

# dev-build

`LEDGER.md` holds the ledger's rules; `.dev/README.md`, Skills, adds the repository's own to the steps it names.

1. **Tier.** What `.dev/README.md` keeps off cards is no card.
2. **Pick.** In `todo/`, each `depends_on` done, `git branch --list 'card/<id>'` empty; `ops` is the owner's; a card touching a screens path waits for its screens' owner review line or "changes nothing the page shows" (`dev-shape`). Recheck its citations on `<base>` (`git merge-base --is-ancestor`, `git grep -n`); first fix the card if one moved.
3. **Claim.** On the card's VM it is checked out: judge left commits on merit. Locally, a worktree: `git worktree add <main checkout>-worktrees/<id> -b card/<id> <base>`, then its setup.
4. **Read.** The card, each touched place's `AGENTS.md`, its `PLAN.md`'s governing Decisions. Confirm `## Builds on`.
5. **Red first.** Extend the test pinning the behaviour (the affected tests of `<base>`); see it fail. Fake only the model. Sub-agents, one level deep, take independent parts, no file shared.
6. **Change.** The smallest. A doc only with a contract. No comment but one `// why:` line. One behavioural change per commit, trailer `Card: <id>`.
7. **Check.** As the diff needs, the repository's checks (`.dev/README.md`, Skills); then `pstack.config.ts`'s `leakCheck` over `main..HEAD`. Never all of the tests, the gate, a real host, credits, sleep or poll. A check runs here unless the VMs rule (`LEDGER.md` and `.dev/README.md`, The lead's rules) sends it to `pstack vm job`.
8. **Close.** `git mv` the card to `done/` with `## Result`: commits, change, each check's command with pass and fail counts, known gaps, the Pick recheck. Never edit `PLAN.md` or `ROADMAP.md`. Stuck after three approaches or a day: to `blocked/` with `## Blocked` (what you tried, the exact failure, what is needed), committing only finished, tested partial work.
9. **Keep up.** `git merge --no-ff main` with the trailer, never a rebase; a conflict keeps both sides, then the card's checks run again.
10. **Review and merge.** `dev-review` follows (in `pstack vm card`'s turns, else a fresh session). Fix only `blocking` findings, everywhere each names; a `should` to the Result or one follow-up card. The lead lands it (`pstack land --batch`).

A feature: `dev-lead` runs `pstack vm card <id>` per ready card, a big feature's with `--base feature/<name>`.
