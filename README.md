# pstack

pstack runs a repository's development as a ledger of cards that four agent roles work. A card is one Markdown file:
a problem, the change proposed and how it is accepted. A feature is a folder with a plan and its cards. The roles are
skills an agent loads: `dev-shape` turns work into cards, `dev-build` builds a card on its own branch, `dev-review`
reviews it to a verdict, and `dev-lead` reads the board, starts card jobs and lands what passed. The `pstack` command
keeps the board, the merge lock and the card jobs, which run on this machine or on boat VMs.

`LEDGER.md` holds the ledger's rules: a card, a feature, the reply contract, how a change lands and the lead's rules.

## Install

pstack needs Bun and git.

1. The command, from `shabarkin/pstack`:

   ```sh
   bun add -g github:shabarkin/pstack
   ```

2. In Claude Code, the skills as a plugin:

   ```text
   /plugin marketplace add shabarkin/pstack
   /plugin install pstack@pstack
   ```

3. In each repository, once: `pstack init`.

## Init

`pstack init`, in a git repository, writes at its root:

- `pstack.config.ts`, the repository's commands, paths and runners, starting with one gate command (`make test`) and
  the local runner, no affected tests and a leak check that passes every push until you set one;
- `.dev/README.md`, where the repository adds its own steps to the skills (Skills) and keeps the owner's directions
  (Working with the owner);
- `.dev/REVIEW-RULES.md`, its own review rules, by step;
- `.dev/todo/` and `.dev/done/`, the empty ledger, each with an empty `.gitkeep` so that a commit keeps it;
- a link to each skill in `.agents/skills/` and `.claude/skills/`, the folders agents load skills from, pointing at
  the pstack it ran from: relative when that pstack is inside the repository (a copy or a submodule), and otherwise
  to the installed pstack, which init then says.

When any of those files exists it names each and writes nothing, and it never writes outside the repository. Commit
what it wrote, but the skills' links only when they are relative: a link to the installed pstack leads nowhere in
another clone. `pstack board` then shows an empty board. With the plugin installed too, Claude Code lists each skill
twice, the repository's link and the plugin's: either one works.

## Commands

| Command | What it does |
|---|---|
| `pstack init` | starts the config, the ledger and the skills' links |
| `pstack board [--json] [--all] [--base <branch>]` | the board: features, ready cards, cards in flight, waiting and blocked ones, plans to shape, problems |
| `pstack vm card <id> [--base <branch>]` | a card's job: its build, its checks and its review, in a worktree beside the checkout or on a boat VM |
| `pstack vm job <name> <commit> [--out <folder>] [--file <path>]... -- <command>...` | a job in a checkout of the commit, on a boat VM or, with no `runners.boat`, on this machine |
| `pstack vm health`, `ps`, `cost`, `stop-all` | the runners' health, the jobs running, the last 24 hours' jobs, starts and VM hours, a stop for every job |
| `pstack vm pool`, `snapshot`, `delete` | boat's warm pool, its snapshot and its VMs |
| `pstack land --batch <card>...`, `land <tip>`, `land --fast <tip>` | lands reviewed cards or a tip on `main` after its jobs pass, then runs `after-land` |
| `pstack after-land <main sha>` | after a landing: the landed cards' worktrees and branches, the features to archive, the audit of `main`'s pushes |
| `pstack ledger commit <message> <path>...` | commits ledger files onto origin's `main` |
| `pstack archive feature <name>`, `loose <yyyy-mm>`, `--sweep` | archives a feature, rolls up a month's loose cards, deletes the branches `main` merged |
| `pstack push <branch>... [--tag <name>]...` | pushes after the leak check, each push a line of `pushes.jsonl` |
| `pstack lock status`, `take`, `release [--force]` | the merge lock and its holder |
| `pstack review-note add card/<id>` | a card's `PASS` note, for a review run elsewhere |

A landing's jobs run on boat when the config sets `runners.boat`, and otherwise on this machine one at a time, each
in a temporary job folder, `PSTACK_JOB`: its command runs in `tree`, a checkout of its commit, beside `in`, the files
it is given, and `out`, its results folder, `PSTACK_OUT`. With no boat, `vm ps` and `vm cost` read this machine's
jobs, and `vm stop-all` writes `STOP` and stops no running job.

The lead's state, its locks, limits, logs and the records of jobs and landings, is `pstack/` in git's common folder,
outside the working tree.

## Config

`pstack.config.ts` default-exports one object, checked when pstack loads it: a missing or wrong key fails with its
name. A command that takes a call's facts (a commit, a shard, the files to run first) is a function that returns the
argument array.

| Key | What it holds |
|---|---|
| `gate` | the full test command, its shard count, which files are tests, the times file, which changes a failing test covers |
| `affected` | the commands that list and run the tests a change affects |
| `lanes` | the suites a change to their paths starts: a name, a command, the paths |
| `checks` | groups of shell lines every landing runs; a group with `paths` runs only when the change touches one |
| `docs` | the docs-only paths, their exceptions, and the command that says when docs still need the checks |
| `small` | the paths beside the code and the areas, which the small route's size reads |
| `risks` | the paths no small route takes, each named |
| `leakCheck` | the command that checks what a push sends |
| `knownFailures` | a Markdown file whose `### Known failures` table a failed job's log is matched against |
| `jobs` | optional: job kinds beside pstack's own that count against `maxJobs` or run a model, and kinds whose VMs keep a ceiling of their own, `max<Name>Vms` in `limits.json` |
| `card` | the runner (`local` or `boat`), the checks run after a build, the build's rules, and the guides a fast landing's review names |
| `runners.boat` | boat's snapshot, environment, checkout, prelude, clean, setup and login hub |

Each landing job writes JUnit XML to its results folder, which pstack reads for its verdicts, flakes and times
(`LEDGER.md`, How a change lands).

## Licence

MIT, in `LICENSE`, with the notices of the two MIT projects that the skills `dev-lead` and `dev-review` adapt.
