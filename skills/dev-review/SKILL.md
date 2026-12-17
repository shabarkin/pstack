---
name: dev-review
description: Review a card branch of the .dev/ ledger, read-only, to REVIEW-VERDICT PASS or CHANGES. Use to review a card branch before it lands.
---

<!-- Adapted, under the MIT licence, from t3dotgg/tstack's `full-send` (a UI change is run, not only tested). -->

# dev-review

You change no code. Lenses may run as sub-agents, one level deep; a lens changes no file in the checkout and writes no verdict. You read the diff and rule on every finding. `.dev/REVIEW-RULES.md` adds the repository's own rules to the steps it names.

1. **Gather.** On the card's VM, `card/<id>` in place; elsewhere, `git worktree add --detach <path> <tip>`. Read `git diff <base>...<tip>`, the card at `<tip>`, its plan's governing Decisions and the `AGENTS.md` of each place the diff touches. A card that merged a `main` its base lacks shows `main`'s own changes in that diff too: of each merge judge only its resolution (`git show --remerge-diff <merge>`).
2. **Judge** from the diff, the card and its `## Result`'s check counts; a check with no result, or a changed package with no typecheck, is a finding. Run only what shows a claim red: a scenario the card names, or a mutation in a worktree of your own, by which a first review sees each new or tightened assertion fail; mutations run on this machine, one at a time, never as VM jobs (`LEDGER.md` and `.dev/README.md`, VMs). Never a typecheck, the gate, a real host or anything that spends credits.
3. **Blocking**, checked against the code (one you could not confirm is a `should` at most), `file:line`, naming every place the rule breaks (`git grep`), the fix holding it in one place:
   1. An acceptance line unmet or shown by nothing runnable; a part of the diff nothing runnable shows and the card does not name; a fix whose scenario passes without it.
   2. A second mechanism beside one that exists; mechanism the card does not need where a simpler equivalent gives the same behaviour (name it); `## Builds on` ignored.
   3. A test weakened, deleted or special-cased to pass, or changed where its guarded code was wrong; a fake at the seam under test; an assertion on incidental text; the network, a real host or the operator's state outside the opt-in lanes; a behaviour another test pins; a read of layout, size, colour or pixels; an assertion that passes with its code broken; a test of a removed behaviour kept.
   4. Data loss, a crash on malformed input, a failure swallowed or wrongly fatal.
   5. The card not in `done/` with an honest `## Result`; another card moved; `PLAN.md` edited.
   6. What `.dev/REVIEW-RULES.md` blocks.
4. **Should and nit** hold no merge: a `should` goes to the Result or a follow-up card; a `nit` is naming, a comment but a `// why:` line, size or wording. Ask for nothing the card does not need.
5. **A re-review** judges the last blocking findings and the fix's diff, mutates only the assertions the fix added or whose guarded code it changed, blocks only on what the fix broke or a missed blocker, and raises no new `should` or `nit` on code the fix left.
6. **Verdict.** Append to the card `## Review`, `<date>, <tool and model>, at <tip>, REVIEW-VERDICT: PASS|CHANGES` and a `- blocking|should|nit: <finding, file:line>` line each; commit only it, `docs(dev): review of <id>`. `CHANGES` only while a blocker stands. End your reply with one line: `REVIEW-VERDICT: PASS` or `REVIEW-VERDICT: CHANGES`; `pstack vm card` takes a `REVIEW-VERDICT: PASS` anywhere in the reply's last line, a `PASSING` too, as a pass.
