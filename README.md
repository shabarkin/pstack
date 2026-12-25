# pstack

pstack runs a repository's development as a ledger of cards that four agent roles work. A card is one Markdown file:
a problem, the change proposed and how it is accepted. A feature is a folder with a plan and its cards. The roles are
skills an agent loads: `dev-shape` turns work into cards, `dev-build` builds a card on its own branch, `dev-review`
reviews it to a verdict, and `dev-lead` reads the board, starts card jobs and lands what passed. The `pstack` command
keeps the board, the merge lock and the card jobs, which run on this machine or on boat VMs.

`LEDGER.md` holds the ledger's rules: a card, a feature, the reply contract, how a change lands and the lead's rules.

## Install

Both runners (Init) need Bun and git on this machine. The boat runner also needs the boat CLI 1.0.180 or later
(https://docs.boat.dev), signed in, and a boat plan that saves a snapshot. The VMs' sign-in (Setup) has two modes. A
login hub on this machine needs CLIProxyAPI here, from brew on macOS or a release on Linux; the VMs reach it through
boat's forward or over Tailscale, which needs Tailscale here. A hub on another machine needs nothing more here,
and its machine runs CLIProxyAPI and Tailscale. Login copies need Claude Code on this machine, and Codex's copy needs
Codex here, signed in (`codex login`).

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

`pstack init [--runner local|boat]`, in a git repository, writes at its root:

- `pstack.config.ts`, the repository's commands, paths and runners, starting with one gate command (`make test`), the
  runner init picks, no affected tests and a leak check that passes every push until you set one;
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

`--runner` picks where card jobs run. In a terminal (stdin and stdout both a TTY) with no `--runner`, init asks:

```text
Where do card jobs run?
  1. here, in a worktree beside this checkout, with this machine's sign-ins
  2. on boat VMs, one per card job, made from a snapshot of this repository
Choose 1 or 2 [1]:
```

An answer that is neither asks `Choose 1 or 2 [1]:` again, and Enter takes 1. With no `--runner` and no terminal, init
picks local.

For boat, init writes `card.runner: "boat"` and `runners.boat: { snapshot: "<checkout>-<repository identity>",
checkout: "<checkout>" }`, the boat runner's two required keys (Config). `<checkout>` is the main worktree's folder
name made a VM name: lowercased, each run of its other characters turned to `-`, and a folder named `job` becomes
`job-repo`, since `~/job` is the runner's own folder on a VM. The repository identity is the first 8 hex digits of the
SHA-256 of `origin`'s address with its scheme, user and `.git` dropped and its host lowercased:
`git@github.com:acme/app.git` and `https://github.com/acme/app` give one identity, two repositories with one folder
name get two snapshot names, and two clones of one repository share one. With no `origin`, init refuses
`--runner boat` before it writes anything, naming `git remote add origin <url>`.

Init then prints what it wrote, where card jobs run and the next steps. For boat:

```text
pstack init: pstack.config.ts, .dev/README.md, .dev/REVIEW-RULES.md, .dev/todo, .dev/done and the skills in .agents/skills, .claude/skills
card jobs run on boat VMs, from the snapshot acme-1a2b3c4d
next:
  1. commit what init wrote, but not the skills' links when they lead outside the repository
  2. pstack setup        boat's sign-in, the VMs' sign-in and its secrets, the snapshot
  3. pstack vm health    what is still missing, and the command for each
```

For local, the second line is `card jobs run here, in a worktree beside this checkout, with this machine's sign-ins`,
followed by ` (--runner boat runs them on boat VMs)` when init picked local with no flag and no terminal, and the next
steps are the commit and `pstack vm health`. The commit's step names the skills' links only when they lead outside the
repository.

Init writes over no file, so to switch the runner later, set `card.runner` in `pstack.config.ts` and, for boat,
`runners.boat` with the two values init would write; then commit and run `pstack setup`.

## Setup

### The walk

`pstack setup [--reconfigure] [--profile <name>] [--snapshot] [--yes] [--hub forward|tailscale] [--hub-url <url>]
[--port <n>] [--hub-config <path>] [--tag <tag>] [--logins claude[,codex]]` reads the config's runner. For the local
runner it prints the setup items (`claude`, `jq` and `git` on `PATH`) and ends. For boat with no `runners.boat` it
prints the one item `missing runners.boat: pstack.config.ts sets card.runner "boat" and no runners.boat; next: set
runners.boat's snapshot and checkout in pstack.config.ts, as pstack init --runner boat writes them`, then `not ready`,
and exits 1. Otherwise for boat it walks these in order, and skips an item found ok:

1. Boat. With no `boat` on `PATH` it prints `missing boat: no boat on PATH; next: install the boat CLI
   (https://docs.boat.dev), then pstack setup` and stops there, and with one older than 1.0.180 it prints `missing
   boat: boat <version>, older than the 1.0.180 pstack needs; next: upgrade the boat CLI (https://docs.boat.dev), then
   pstack setup` and stops there too. Signed out (`boat status --check`), in a terminal it
   asks `boat is signed out on this machine. Sign in now (boat onboard)? [Y/n]` and runs `boat onboard`, which holds
   the terminal. Without one the item's next step, which health prints too, is `boat onboard in a terminal, or boat
   login --key-stdin < <a file holding a boat API token>`.
2. The repository: a commit on `main`, an `origin` that answers and a git identity. Each missing one is named with its
   step: with no remote named `origin`, `git remote add origin <url>, then git push origin main`, and with one that does
   not answer, git's first error line and `git remote set-url origin <url>, then git push origin main`.
3. The VMs' sign-in. With one chosen (the profile's file exists) it asks:

   ```text
   Keep the VMs' sign-in (the hub through boat's forward, http://127.0.0.1:8317, profile acme-3f9a1c)? [Y/n]
   ```

   or, with login copies, `Keep the VMs' sign-in (login copies for claude, profile acme-3f9a1c)? [Y/n]`. A kept
   profile is asked for each secret it lacks, and one whose logins hold `codex` for Codex, as below. With none chosen,
   on `n`, or with `--reconfigure`, it asks:

   ```text
   How do Claude Code, Codex and agy sign in on the VMs?
     1. a login hub (CLIProxyAPI) on this machine, through boat's forward: your sign-ins stay here, each VM gets only a key to the hub, and this machine stays on while a job runs
     2. a login hub (CLIProxyAPI) on this machine or another of yours, over Tailscale: your sign-ins stay there, and each VM gets only a key to the hub
     3. copies of your sign-ins: a Claude token from `claude setup-token` and your Codex login without its refresh token; each sits on a VM only while its job runs
   Choose 1, 2 or 3 [1]:
   ```

   Enter takes the profile's mode: 3 for a profile of login copies, 2 for a profile of the hub over Tailscale, and
   otherwise 1. Answer 1 asks no address and no tag. Answer 2 then asks:

   ```text
   Where does the hub run?
     1. on this machine
     2. on another machine
   Choose 1 or 2 [1]:
   ```

   Enter takes 2 for a profile of the hub over Tailscale whose address's host is not this machine's tailnet name, or
   with no `tailscale` here, and otherwise 1.
   Answer 1, and answer 2 then 1, first set the hub up on this machine as `--hub forward` and `--hub tailscale` do (A
   hub on this machine), each step asked unless `--yes`, and answer 1's profile takes the port of the hub's config.
   Answer 2 then 2 sets none up here and takes the hub at the address given. Either way, answer 2 asks `The hub's
   address [<the profile's, if any>]: `, where a hub on this machine's address defaults to its tailnet URL, and `The tag
   the VMs join your tailnet with [<the profile's, else tag:pstack>]: `, and refuses an address that is no http(s)
   URL or holds a user or a password, and a tag that is no `tag:<name>`, as Secrets says a prompt refuses an answer.
   It asks for each secret the profile lacks with a hidden prompt and stores it (Secrets), then writes `sign-in.json`
   and the profile (The VMs' sign-in): a hub set up on this machine has stored its `hub-key`, so answer 1 asks none and
   answer 2 then 1 only the auth key, and through boat's forward the prompt for the hub's key names
   `http://127.0.0.1:<port>` as `<url>`. An address, typed or given, other than the one whose key the profile holds (the
   hub set up on this machine, else the profile's hub) asks for that hub's key and replaces the stored `hub-key`, and a
   tag other than the profile's asks a new `tailscale-auth-key` and replaces it. Before the auth key it prints `The tag
   must be listed under tagOwners in your tailnet's policy file, and the key made for it: reusable and ephemeral.`, and
   the prompts are:

   ```text
   A reusable auth key for tag:pstack, from your tailnet's keys page (input hidden):
   The key the hub at <url> accepts (input hidden):
   ```

   On 3, login copies, when the profile holds no `claude-token`, or with `--reconfigure`, it needs `claude` on `PATH`:
   with none the step stops and asks for no token, and the end lists `missing claude: no claude on PATH; next: npm
   install -g @anthropic-ai/claude-code`. Otherwise it asks:

   ```text
   Make a Claude token now (claude setup-token, which opens your browser)? [Y/n]
   Paste the token claude setup-token printed (input hidden):
   ```

   A yes first runs `claude setup-token`, which holds the terminal; one that exits nonzero stops the step, asking for
   no paste, with the item `missing the VMs' sign-in: claude setup-token, exit <n>; next: claude setup-token in a
   terminal, then pstack setup`. The pasted token is stored as the profile's `claude-token`, replacing the stored one
   under `--reconfigure`.

   Then Codex. On 3, when this machine's Codex login (The VMs' sign-in) is a ChatGPT login, it asks:

   ```text
   Copy your Codex login (<file>) to codex jobs, without its refresh token? [Y/n]
   ```

   and a yes adds `codex` to the profile's logins. When the login is an API key it asks instead:

   ```text
   Your Codex login is an API key, which works until you revoke it. Copy it to each codex job's VM? [y/N]
   ```

   and a yes adds `codex` and the consent, `"codexApiKey": true`. With `--logins claude,codex`, or a kept profile whose
   logins hold `codex`, the first question is not asked, and the second is asked in a terminal unless the profile holds
   the consent, which only `--reconfigure` drops. With no login here setup prints nothing of Codex unless `codex` is
   named that way: then the profile keeps `codex`, and the end's item `the Codex login` names `codex login, then pstack
   setup --logins claude,codex`. For a ChatGPT login, setup then runs a job's check (The VMs' sign-in) for the default
   time to live, 4 h, which may renew the login, and a check that refuses leaves the item `the Codex login` missing
   (The VMs' sign-in).

   Setup writes `sign-in.json` and the profile only once the new choice is complete, after the secrets it asks are
   stored. A refused answer, a flag value it refuses, such as a `--hub-url` that is no http(s) URL, or a
   stopped step leaves both as they were, byte for byte. The step stops at an item a step of the hub on this machine
   leaves (A hub on this machine), at no `claude` and at `claude setup-token` exiting nonzero; setup then offers no
   snapshot, and the end lists the step's item in place of a missing `the VMs' sign-in` item, while an ok one, for the
   profile left as it was, stays.
4. The snapshot, offered only when the repository's items hold, boat is signed in, the sign-in step did not stop and
   boat's listing answered: a listing that fails leaves the item `missing the snapshot: <the listing's failure>; next:
   boat snapshots --all --json` and builds nothing, `--snapshot` or not. When boat lists none of the config's
   `snapshot` it asks, the VM's type being the config's `snapshotType`:

   ```text
   Build the snapshot acme-1a2b3c4d now? It starts one default VM for about 10 minutes, within boat's included starts. [Y/n]
   ```

   When this clone's receipt lacks a tool the VMs' sign-in needs, `curl` for the hub through boat's forward and
   `tailscale` for the hub over Tailscale, it asks:

   ```text
   The snapshot acme-1a2b3c4d holds no tailscale, which the hub over Tailscale needs. Build it again now? It starts one default VM for about 10 minutes, within boat's included starts. [Y/n]
   ```

   A yes runs what `pstack vm snapshot` runs; a failed build is printed and the walk goes on. Setup never starts a paid
   VM: the price check runs before the question, and a start past the plan's included starts, the start budget or a
   priced next start asks nothing and prints `refused: <the starts line>; setup starts no paid VM: wait until the
   window frees, or run pstack vm snapshot --over-budget yourself`, and the item stays missing. `PSTACK_OVER_BUDGET`
   does not reach setup.
5. The end. Setup prints the setup items as `pstack vm health` prints them, then `ready` and exits 0 when every one is
   ok, and otherwise `not ready` and exits 1. Job lines play no part.

Without a terminal setup asks nothing: it prints each missing item's next step and goes on.

`--snapshot` answers the snapshot's question yes and is setup's one spend. `--yes` accepts an install, a config edit, a
service start or `tailscale serve` on this machine, and never a spend or a sign-in. `--hub forward|tailscale` with no
`--hub-url` is a hub on this machine, which setup sets up (A hub on this machine); through boat's forward the profile
then takes the port of the hub's config. Any other choice by flag sets up none: `--hub-url <url>`, with or without
`--hub tailscale`, is a hub on another machine, and without `--hub`, `--port <n>` means the hub through boat's forward
and otherwise `--hub-url` or `--tag <tag>` the hub over Tailscale; `--hub-url` with `--port` and no `--hub` names both
and is refused. `--hub` wins over the other's flags. Without a hub
set up here, the forward's port is `--port`, by default the profile's forward port, else 8317, and no address or tag is
asked. `--hub-url` and `--tag` set the hub over Tailscale without asking: a flag given replaces what it names, and a
value not given keeps the profile's, or is asked in a terminal; a hub on this machine's address defaults to its tailnet
URL (A hub on this machine). The tag defaults to `tag:pstack`, and without a terminal and with no profile a hub over
Tailscale needs `--hub-url`, or `--hub tailscale` for one on this machine. `--logins claude[,codex]` picks login copies
without asking: it takes a comma list of `claude` and `codex`, `claude` is required, and beside a hub's flag
(`--hub`, `--hub-url`, `--port`, `--hub-config`, `--tag`) it is refused, since a profile has one mode. `--profile
<name>` names the profile, which `sign-in.json` names once the choice is written. `--reconfigure` asks the sign-in
question again. Without a terminal, each secret goes in first, but the `hub-key` that setup makes for a hub on this
machine: `pstack secret set <name> [--profile <name>]` with the value on stdin.

To change a choice, run `pstack setup --reconfigure` in a terminal, or `pstack setup` with the flags. To rotate a
secret, run `pstack secret set <name> --replace`, or for a Claude token `pstack setup --reconfigure` in a terminal.
Secrets says where each secret lives.

### A hub on this machine

With `--hub forward|tailscale` and no `--hub-url`, or the walk's answer 1 or answer 2 then 1, the hub, CLIProxyAPI, runs
on this machine, and the walk sets it up at the VMs' sign-in. Each step runs only when its check finds it missing, after
a yes in a terminal or with `--yes`:

1. The install: `cliproxyapi` on `PATH`. Else on macOS (`uname -s` is `Darwin`) it asks `CLIProxyAPI is not installed.
   Install it now (brew install cliproxyapi)? [Y/n]` and runs it; on Linux the item is `missing cliproxyapi: no
   cliproxyapi on PATH; next: install it from the CLIProxyAPI releases page, then pstack setup --hub …`.
2. The config: `--hub-config <path>`, else the default of `-config` that `cliproxyapi -h` prints, quoted or not, on
   stderr or stdout. A relative default, such as `config.yaml`, is taken from the home folder, where a user unit runs
   the hub, so the config, the unit's `ExecStart` and every command setup names hold its absolute path. A config
   holding `access`, or a `config-version` of 8 or more, keeps its port at `server.port`, its bind address at
   `server.host` and its keys at `access.api-keys`; any other keeps them at `port`, `host` and `api-keys`, and `<keys>`
   below is that place. With no file there it asks the question below and writes the `cliproxyapi.conf.default` beside
   `<path>` when there is one, else a `config-version: 8` config, with its bind address `127.0.0.1`, its port `8317` or
   `--port <n>`, and no keys:

   ```text
   Write a config for the hub at <path>: it listens on 127.0.0.1:8317 only and only you can read it? [Y/n]
   ```

   An existing config's port is the hub's, and a different `--port` is refused. A config inside a git worktree that
   does not ignore it, open to others (any group or other mode bit), or no YAML is refused, naming why (for the mode,
   the `chmod` that fixes it; for YAML, the line and column alone). A config that is no YAML mapping (a scalar such as
   `null`, or a list) is an item, `missing the hub's config: <path> is no YAML mapping; next: write the hub's settings
   in it as key: value lines, then pstack setup --hub …`, and an empty file is a config with no settings.
   Every write goes into a temporary file made 0600 before its first byte, then renamed over the config, and an edit
   keeps every comment and key of its YAML.
3. The hub running: `GET http://127.0.0.1:<port>/v1/models` answers. Else on macOS it asks `Start the hub now (brew
   services start cliproxyapi)? [Y/n]`, and on Linux `Start the hub now as your user service (systemctl --user enable
   --now cliproxyapi)? [Y/n]`, which first writes the user unit
   `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/cliproxyapi.service` (`ExecStart=<cliproxyapi's path> -config
   <path>`). Setup then waits up to 30 s for an answer, and otherwise names `cliproxyapi -config <path>, which prints
   why it does not start, then pstack setup --hub …`. Without its tool on `PATH` the item's next step is `start it
   yourself with cliproxyapi -config <path>, then pstack setup --hub …`.
4. The key: the profile's `hub-key` (Secrets), made when not stored (32 random bytes, hex), and added to the config's
   `<keys>` when not there, after `Add a key for the VMs to <path> (<keys>)? [Y/n]`. A hub that does not take the
   key (a 200 to it), within 30 s of that edit or at once when the config already held it, needs a restart,
   `<restart>`: `systemctl --user restart cliproxyapi`, or on macOS `brew services restart cliproxyapi`. Through the
   user unit setup wrote, its file exactly as setup writes it for this `cliproxyapi` and config, `--yes` restarts it,
   and otherwise setup asks `The hub refuses the key in <path>. Restart it now (<restart>)? [Y/n]`. On macOS and for a
   unit setup did not write, it asks the same in a terminal only, default no (`[y/N]`), `--yes` or not, and otherwise
   the item is `missing the hub's key: http://127.0.0.1:<port> refused profile <p>'s hub-key; next: restart the hub
   yourself, then pstack setup --hub …`. A restart that exits nonzero ends the step at once: `missing the hub's key: …
   refused profile <p>'s hub-key, and <restart> exited <code>; next: restart the hub yourself, then pstack setup --hub
   …`. Setup never removes or prints a key.
5. The hub's hosts: `/v1/models` with the key. With no `claude-` model, in a terminal it asks the first question
   below and runs the sign-in in the terminal; otherwise the item is `missing the hub's Claude sign-in: …; next:
   cliproxyapi -claude-login -config <path>, then pstack setup --hub …`, and setup ends `not ready` (exit 1). In a
   terminal only, and default no, it asks the second when no `gpt-` model is listed, and the third when no `gemini-`
   model is:

   ```text
   The hub has no Claude sign-in, which every card's review needs. Sign it in now (cliproxyapi -claude-login -config <path>)? [Y/n]
   The hub has no Codex sign-in, which codex builders need. Sign it in now (cliproxyapi -codex-login -config <path>)? [y/N]
   The hub has no agy models, which agy builders need. Sign it in now (cliproxyapi -antigravity-login -config <path>)? [y/N]
   ```

   A sign-in that exits nonzero ends the hub's steps at once, with no wait on the hub and no profile: `missing the
   hub's Claude sign-in: cliproxyapi -claude-login -config <path> exited <code>; next: cliproxyapi -claude-login
   -config <path>, then pstack setup --hub …`, and likewise the items `the hub's Codex sign-in` and `the hub's agy
   sign-in`.

6. Tailscale, with `--hub tailscale`, after the hub's steps: the `tailscale` CLI on `PATH`, else
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, which setup names by the path it found, `<the CLI>` below.
   With neither the item is `missing tailscale: …; next: install Tailscale and sign in, then pstack setup --hub
   tailscale …`, and signed out (`tailscale status --json`'s `BackendState` not `Running`) it is `missing tailscale
   sign-in: tailscale is <state>; next: <the CLI> up, then pstack setup --hub tailscale …`. When `tailscale serve
   status --json` maps no HTTPS port `<port>` to `http://127.0.0.1:<port>`, it asks `Serve the hub on your tailnet
   (<the CLI> serve --bg --https=8317 http://127.0.0.1:8317)? [Y/n]` and runs it; a refused serve is `missing tailnet
   HTTPS: …; next: turn on HTTPS certificates in your tailnet's DNS settings, then pstack setup --hub tailscale …`.
   The hub's URL is `https://<Self.DNSName without its trailing dot>:<port>`, the default of `The hub's address
   [...]: `; then come the tag and the secrets as in the walk, and since the `hub-key` is stored, only the auth key is
   asked, after the `tagOwners` line.

With `--hub forward`, setup then writes the hub through boat's forward at the config's port (The VMs' sign-in).

A step whose tool (`brew`, `systemctl`) is not on `PATH` is an item naming it, before its question. A step declined, or
met with no terminal and no `--yes`, leaves everything as it is and becomes an item that setup's end prints with the
others, `missing <item>: <detail>; next: <the command or edit>, or pstack setup --hub <forward|tailscale> --yes`, with
the `--port` and `--hub-config` given, as in `missing the hub's key: …; next: add profile <p>'s hub-key to <path>'s
<keys>, or pstack setup --hub forward --yes`. Any other item's next step is `<the command or edit>, then pstack setup
--hub <forward|tailscale>`, with the `--port`, `--hub-config` and `--yes` given, in that order. Both give
`--hub-config` its absolute path. Setup then ends `not ready` and exits 1.

`--hub-config` is for a hub on this machine: without `--hub`, or with `--hub-url`, it is refused.

### Secrets

`pstack secret set <name>` keeps a secret. In a terminal it asks with a hidden prompt; otherwise it reads the value from
stdin to its end (`pstack secret set hub-key < file`). A value is never a flag or an argument. It is one line of
printable ASCII: a trailing newline (`\n` or `\r\n`) is dropped, and an empty value, or one holding a control byte or a
character past ASCII, is refused. At the hidden prompt Enter ends the value, Backspace deletes a character and Ctrl-U
clears the line; a paste holding a line end with anything after it is refused whole, never stored in part. In a terminal
a refused answer, hidden or typed, prints `refused: <why>` and is asked again, three answers in all, after which the
command fails naming the flag or stdin form that gives it and changes nothing; on stdin a refused value fails at once.
Ctrl-C at the prompt stores nothing and exits 130. A secret's name and a profile's name are a lowercase letter then up
to 62 lowercase letters, digits or `-`.

Each secret belongs to a sign-in profile and is kept under service `pstack`, account `<profile>/<name>`. With no
`--profile` it is the clone's profile: the one `sign-in.json` in pstack's folder (`pstack/` in git's common folder)
names, and otherwise the clone's own default, `<the main worktree's folder name>-<6 hex digits of the SHA-256 of git's
common folder>`, the folder name lowercased and its other characters turned to `-`. So two clones of one repository
keep two sets of secrets, and `--profile <name>` shares one set between clones.

The store is, by system:

- macOS: the login Keychain. A write goes on `security -i`'s stdin, so the value is in no process's arguments, and a
  locked Keychain fails naming `security unlock-keychain`.
- Linux and other systems: the Secret Service through `secret-tool`, when `DBUS_SESSION_BUS_ADDRESS` is set and a
  `secret-tool lookup` answers, and otherwise the file store.
- The file store: `${XDG_CONFIG_HOME:-$HOME/.config}/pstack/secrets/<profile>/<name>`, in pstack's user folder
  `${XDG_CONFIG_HOME:-$HOME/.config}/pstack`, each file 0600 in 0700 folders, written to a temporary file and renamed.
  A read refuses a file or folder others can read and names the `chmod` that fixes it.

`PSTACK_SECRET_STORE` (`keychain`, `secret-tool` or `file`) picks the store instead. `pstack secret list` names the
store in use and why, and for the profile each of the VMs' sign-in secrets (`hub-key`, `tailscale-auth-key`,
`claude-token`, `agy-login`), stored or not, never a value; with `--json` it prints
`{ store, why, profile, secrets: [{ name, stored }] }`.

Setting a value different from the one stored is refused without `--replace`: `pstack secret set <name> --replace`
rotates a secret. Setting the same value again changes nothing. `pstack secret rm <name>` removes one, and removing
one the profile does not hold changes nothing. No value is printed, logged or written into a worktree, and a failed
store command prints none of its output.

### The VMs' sign-in

A card job on boat and a `vm job … --sign-in [<hosts>]` job sign the job's hosts in on its VM through the clone's
sign-in profile (Secrets). `sign-in.json` names it as `{ "profile": "<name>" }`, with no other key, and the profile is
`profiles/<name>.json` in pstack's user folder. It holds one of two modes: a login hub, which the VMs reach through
boat's forward or over Tailscale, or login copies. The hub through boat's forward is a login hub on this machine,
reached from the VM through `boat forward`:

```json
{ "hub": { "transport": "forward", "port": 8317 } }
```

Its URL is `http://127.0.0.1:<port>`, on this machine and inside the VM alike. It needs only the secret `hub-key`
(`pstack secret set`), and the receipt's tools to hold `curl`, which the VM's probe uses. The hub over Tailscale is a
login hub on this machine or another, reached over Tailscale:

```json
{ "hub": { "transport": "tailscale", "url": "https://…", "tag": "tag:…" } }
```

A URL holding a user or a password is refused. It needs the secrets `hub-key` and `tailscale-auth-key`, and the
receipt's tools to hold `tailscale`. Either way the hub's key is sent only to the profile's URL.

Login copies, a host's own sign-in placed on a VM for one job, Claude Code's and Codex's:

```json
{ "logins": ["claude", "codex"] }
```

`claude` is required: every review is Claude's. It needs the secret `claude-token`, a token `claude setup-token`
makes, and no tool on the snapshot. Codex's copy is read from this machine's login, `$CODEX_HOME/auth.json` (by
default `~/.codex/auth.json`), and needs no secret; an API-key login goes only with the profile's consent,
`"codexApiKey": true`, which setup asks for.

`--sign-in` takes a comma list of `claude`, `codex` and `agy`, by default `claude`, and a `--sign-in` job never runs on
the warm pool. A card job's hosts are `claude`, which runs every review, and its builder's host. Before the start lock,
with a hub, the job checks that its secrets are stored and that `GET <url>/v1/models` with `Authorization: Bearer
<hub-key>` answers 200 within 5 s with a list holding, for Claude, a model whose id starts with `claude-`, for a
`codex/<model>` or `agy/<model>` builder that model, and for Codex or agy with no builder's model any model; with login
copies it checks that `claude-token` is stored and, for a job whose hosts hold `codex`, Codex's login (below). Under the
lock, before a card job's claim of `card/<id>`, the start line and `boat new`, a gap refuses a job no VM runs yet with
exit 69 and the line health prints, `missing the VMs' sign-in: <detail>; next: <command>`: a 401 names the key and
`pstack secret set hub-key --replace`, no answer names the address, a short list names the missing models, a missing
secret names `pstack secret set <name>`, a secret the store refuses to read (Secrets) names its `chmod` or `security
unlock-keychain`, a missing `claude-token` names `pstack setup in a terminal, or claude
setup-token in a terminal, then pstack secret set claude-token`, a missing profile names `pstack setup in a terminal,
pstack setup --hub forward, pstack setup --hub-url <url> --tag <tag>, or pstack setup --logins claude`, and a malformed
one names `pstack setup`. Through boat's forward the address is `http://127.0.0.1:<port>`, so with this machine's hub
down a new job exits 69 before `boat new`, naming it. A job its VM still runs, or kept with its work, goes on with the
hub down, the sign-in's values masked. A receipt lacking the hub's tool, `curl` through boat's forward or `tailscale`
over Tailscale, is `missing the receipt's tools`, naming `pstack vm snapshot`.

Codex's login is checked and copied only for a job whose hosts hold `codex`, a `codex/<model>` card or a `--sign-in`
naming `codex`, when the profile's logins hold it; a `claude/<model>` card and a `--sign-in claude` job get none. The
check reads a ChatGPT login's access token's `iat` and `exp` from the token, with no network. When less than half its
life, or less than the job's time to live plus 30 minutes, is left, pstack takes the lock `locks/codex-<8 hex digits of
the SHA-256 of the login file's real path>` in its user folder (Secrets), waiting while another pstack holds it, and
reads the file again. If it is still due, pstack runs `codex app-server`, sends `initialize`, `initialized` and
`account/read` with `refreshToken: true`, and keeps its stdin open until the answer, within 60 s, so that codex itself
writes the renewed file. A renewal that fails, leaves the file unchanged or leaves less than the job needs is a gap
naming `codex login, then pstack setup --logins claude,codex`, as is no login. Such a renewal, in a job's check or
setup's, is remembered against the login's content: until the login file changes, setup's end and health list `missing
the Codex login: <the check's words>; next: codex login, then pstack setup --logins claude,codex`. An API-key login
without the profile's consent is a gap naming `pstack setup --logins claude,codex in a terminal`.

Once the VM is made, a hub's sign-in reaches it as the job's credentials (Commands): over Tailscale, `sudo -n tailscale
up --auth-key=file:<temporary file> --advertise-tags=<tag> --hostname=<job> --ssh=false --timeout=90s --reset`, the auth
key on ssh's stdin and never in an argument, and, through either and for the job's hosts alone, Claude's
`~/job/claude/settings.json` (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`), Codex's `~/job/codex/config.toml` (a model
provider `hub` at `<url>/v1`, the key its bearer token) and agy's gateway, `~/job/agy/settings.json`, each naming the
hub's URL and key. A Claude copy reaches it the same way, as Claude's credential `~/job/claude/token`, for a job whose
hosts hold `claude`, a card job always, and no `tailscale up` runs. Claude's turns get it as `CLAUDE_CODE_OAUTH_TOKEN`,
with no `ANTHROPIC_*` variable. A Codex copy reaches it as Codex's credential `~/job/codex/auth.json`, so Codex's turns
get `CODEX_HOME=~/job/codex`. It holds only the fields of the login's type, each with `auth_mode`: a ChatGPT login's
`tokens` with `refresh_token` emptied, or an API key's `OPENAI_API_KEY`. The file on this machine is never sent, and the
job's log masks `tokens.access_token`, `tokens.id_token` and `OPENAI_API_KEY`. The copy's access token is a bearer token
and acts for the account until it expires. A VM cannot renew it: a Codex refresh token is single-use, and one spent on a
VM would leave this machine's login unable to renew. An agy builder's turns get no copy and use the VM's own sign-in.

With the hub through boat's forward, once the credentials reach the VM and before the job's command, pstack runs `boat
forward <vm> --reverse --local <port>` on this machine, which makes this machine's port reachable inside the VM at
`127.0.0.1:<port>`, and keeps it until the job's end. Before each start a listener on the VM's port is freed only when
its pid is the one recorded in `~/job/forward.pid` on the VM; any other listener fails the job, naming its process
(`127.0.0.1:<port> on <vm> is held by <name> (pid <n>), no listener of this job's forward`), and is never killed. Once
the forward is up, pstack records the VM's listener on the port in `~/job/forward.pid`, its pid from `ss -ltnp`, else
from `/proc/net/tcp` and `/proc/<pid>/fd`; `ss` and the search of `/proc` run as root on the VM (`sudo -n`). A probe
from the VM then asks `http://127.0.0.1:<port>/v1/models` with `curl -K -`, the hub-key in curl's config on ssh's stdin
and never in an argument; it must answer 200, and the job's command starts only then.

When the forward exits while the job runs, pstack frees the port from the recorded pid alone (`sudo -n kill`) and
starts the forward again after 5 s, at most 5 starts in all. After the fifth exits, the job fails saying so, and its VM
is left running, as when an attach is lost. The job's end, a failure and a signal stop the forward. Running the same
command again for a job its VM still runs attaches and starts the forward, freeing a dead tunnel's listener only when
its pid is the one the first run recorded, and otherwise failing, naming it. This machine stays on, awake and online
while such a job runs: the VM reaches the hub only through it.

When a card job's turn fails naming `authentication_error`, an HTTP 401 or an expired OAuth token, the turns' script
prints `== <host>: the VM's sign-in was refused: pstack setup --reconfigure`, the host being the failing turn's
(`claude` for a review on a `codex/<model>` card), and the job ends 1.

## Commands

`pstack --help` (also `-h` and `help`) prints the usage and the commands, the scripts of `src/` that export `main`,
and exits 0; an unknown command fails with the same text and exits 1.

| Command | What it does |
|---|---|
| `pstack init [--runner local\|boat]` | starts the config and its runner, the ledger and the skills' links |
| `pstack setup [--reconfigure] [--profile <p>] [--snapshot] [--yes] [--hub forward\|tailscale] [--hub-url <url>] [--port <n>] [--hub-config <path>] [--tag <tag>] [--logins claude[,codex]]` | walks the setup items: boat and its sign-in, the repository, the VMs' sign-in and its secrets, a hub on this machine, the snapshot; then `ready` or `not ready` |
| `pstack secret set <name> [--profile <p>] [--replace]`, `list [--profile <p>] [--json]`, `rm <name> [--profile <p>]` | keeps a secret in this machine's store, names the store and which of the VMs' sign-in secrets a profile holds, removes one |
| `pstack board [--json] [--all] [--base <branch>]` | the board: features, ready cards, cards in flight, waiting and blocked ones, plans to shape, problems |
| `pstack vm card <id> [--base <branch>]` | a card's job: its build, its checks and its review, in a worktree beside the checkout or on a boat VM |
| `pstack vm job <name> <commit> [--out <folder>] [--file <path>]... [--sign-in [<hosts>]] -- <command>...` | a job in a checkout of the commit, on a boat VM or, with no `runners.boat`, on this machine |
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

`pstack vm health` prints the setup items of the config's runner first, each `<item>: <detail>` or `missing <item>:
<detail>; next: <command>`: for the local runner `claude`, `jq` and `git` on `PATH`; for boat with no `runners.boat`
the item `runners.boat` alone (Setup); otherwise the boat CLI and its version, its sign-in (`boat status --check`), a
commit on `main`, an `origin` that answers and a git identity, then,
once boat is signed in, `limits.json`, the day's starts, the snapshot and the receipt's tools. The snapshot is there
when `boat snapshots --all --json` lists the config's `snapshot` ready, whichever machine made it; the receipt, this
clone's `snapshot.json`, is shown beside it and never stands in for it. For boat with the VMs' sign-in in use, `the VMs'
sign-in` is an item too: ok with its mode, the hub's URL and the profile (`the VMs' sign-in: login copies for claude,
profile acme-3f9a1c` with login copies), and missing with the words a job's refusal prints. When the profile's logins
hold `codex`, `the Codex login` is one too: ok with `a ChatGPT login at <file>, its access token valid for <h> h <m>
min more, until <time>` (`its access token expired at <time>` once expired) or `an API key at <file>`, and missing
with a job's words for no login, an API key without consent or a renewal a check refused (The VMs' sign-in). Health
reads the token's life and never renews it. The login hub's answer, for boat with a hub, and the stalled and failed
jobs of the last 24 hours follow. With the VMs' sign-in through a hub,
the hub is the profile's, asked with its `hub-key` for Claude's models alone: `hub <url>: 200 in <n> ms to the
profile's hub-key, models for claude`, or on a gap its status or `no answer` and time alone, the reason in the sign-in
item.
`--json` prints `{ healthy, setup: [{ item, ok, detail, next }], hub: { url, status, ms, ok }, stalled, failed }`, and
health exits 1 while an item is missing, the hub is not healthy or a job stalled or failed. A job on boat checks boat and its sign-in
before it starts, and a job that makes a VM the snapshot and the receipt's tools too: the missing ones refuse it, the
VMs' sign-in only a job no VM runs yet and with the snapshot's and the receipt's gaps beside it, with exit 69 and a
`REFUSED: <the line health prints>` line for each, before it claims a branch or makes a VM. Without `--over-budget` a
job that makes a VM reads its starts there too, and `boat limits --json` failing refuses it the same way, with `missing
starts: boat limits --json, exit <n>; next: boat limits --json`.

`pstack vm snapshot` makes its build VM, `<snapshot>-build`, with the label `pstack-snapshot=<snapshot>`, and deletes a
leftover of that name only when `boat list --label` lists it under that label; otherwise it fails with exit 1, naming
the VM. The build VM is of the boat type `snapshotType`, and with no `setup` it runs pstack's `boat-setup.sh` (Config).
After the setup script it asks the VM which of git, jq, curl, claude, codex, agy and tailscale its `PATH` holds, then
saves the snapshot and writes the receipt: `snapshot`, `at`, `main` and `holds`, the tools found. The receipt's tools
are missing when the receipt names the snapshot and lacks a tool the job needs: for a card job built by `codex/` or
`agy/` that tool, and with the VMs' sign-in through a hub, in health too, its tool: `curl` for the hub through boat's
forward and `tailscale` for the hub over Tailscale.

A card job on boat brings its VM the checkout on `card/<id>`, its turns' script, and pstack's `skills/` and
`LEDGER.md` in `~/job/pstack/`. Before its first turn it links each skill into the checkout's `.agents/skills/` and
`.claude/skills/` where the checkout holds none of that name, and writes each link into `.git/info/exclude`: a skill
the repository commits wins, and no commit takes a link.

A job's credentials, each a host's file (`claude`, `codex` or `agy`), and a `vm job`'s `--secret` values reach its VM in
one upload, on ssh's stdin, into files only the VM's user reads: each host's under `~/job/<host>/`, the secrets in
`~/job/secrets`, which the job's runner loads and removes before its command. A `--secret` named after a variable a
host's credential sets (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`,
`CODEX_HOME`, and agy's `AGY_LLM_GATEWAY_URL`, `AGY_LLM_GATEWAY_API_KEY` and `AGY_LLM_GATEWAY_WIRE_PROTOCOL`) is
refused before the job starts. In a card job each host's turn holds only its own credential in its environment:
Claude's turns, the build when Claude builds and every review, get `CLAUDE_CONFIG_DIR` and the base URL and token of
`~/job/claude/settings.json`, or `CLAUDE_CODE_OAUTH_TOKEN` from `~/job/claude/token`; Codex's turns get `CODEX_HOME`,
`~/job/codex`; agy's turns get the gateway URL and key of `~/job/agy/settings.json`. The
repository's checks and the merges of `main` run with none. The turns' script unsets each provider variable it inherited
and gives each host's back to that host's turns alone, before its credential's, which is how a job on this machine keeps
the sign-in of its environment. It prints `***` in place of each value of 16 characters or more in those files, so
neither boat's log of the job's process on the VM nor the job's log on this machine holds one; that log also masks each
credential file's whole text, each `--secret` value and each value of the VMs' sign-in as it arrives.

When a job's work does not come home or its VM is not deleted, the job first removes boat's logs of its processes and
everything in `~/job` but `start`, `pid`, `exit`, `out` and the runner, `run.sh`, which holds no value: the credentials,
the turns' transcripts and errors and the checks' output go, and the VM keeps the checkout. Run again on a VM kept with
its work, the same command takes the saved exit and the job's log on this machine, without attaching again, and brings
the work home.

The lead's state, its locks, limits, logs and the records of jobs and landings, is `pstack/` in git's common folder,
outside the working tree.

## Config

`pstack.config.ts` default-exports one object, checked when pstack loads it: a missing or wrong key fails with its
name, and with no file a command fails with `no pstack.config.ts at <root>; next: pstack init`. A command that takes a
call's facts (a commit, a shard, the affected test files) is a function that returns the argument array.

| Key | What it holds |
|---|---|
| `gate` | the full test command, its shard count, which files are tests, the times file, which changes a failing test covers |
| `affected` | the commands that list and run the tests a change affects |
| `lanes` | the suites a change to their paths starts: a name, a command, the paths |
| `checks` | groups of shell lines every landing runs before its tests, which start only once all pass; a group with `paths` runs only when the change touches one |
| `docs` | the docs-only paths, their exceptions, and the command that says when docs still need the checks |
| `small` | the paths beside the code and the areas, which the small route's size reads |
| `risks` | the paths no small route takes, each named |
| `leakCheck` | the command that checks what a push sends |
| `knownFailures` | a Markdown file whose `### Known failures` table a failed job's log is matched against |
| `jobs` | optional: job kinds beside pstack's own that count against `maxJobs` or run a model, and kinds whose VMs keep a ceiling of their own, `max<Name>Vms` in `limits.json` |
| `card` | the runner (`local` or `boat`), the checks run after a build, the build's rules, and the guides a fast landing's review names |
| `runners.boat` | boat's snapshot and checkout, both required, and with defaults (below) its environment, prelude, results, clean, warm, snapshot type and setup |

`gate.command` is given `main`, `tip`, `affected` (the test files `affected.list` named), `own` (the test files the change
adds or edits), and, when it is split or has earlier times, `shard` and `times`. A flake, a test that passes its rerun,
should fail the gate only in a file of `own`: the change wrote that test, while an affected one may have been flaky before.

`gate.only` is optional: a command that runs the test files `files` names and no others, given `main`, `tip`, `files` and
`own`. With it, a full landing that follows a red gate and changes nothing since but test files and docs-only paths runs
the files that failed, flaked, never reported or changed, and those that passed stand in. So with `gate.only` set,
`gate.tests` must match the files that run as tests and no helper they share, each shard must hold whole files, and a gate
with a step beside its test files must run that step in `only` too. A red job that names no failed test, or whose log holds
Bun's `Unhandled error between tests`, proves no file. Without `gate.only`, every repair runs the whole gate.

Each landing job writes JUnit XML to its results folder, which pstack reads for its verdicts, flakes and times
(`LEDGER.md`, How a change lands).

In `runners.boat`, `snapshot` and `checkout` are required, and `checkout` may not be `job`. Every other key is
optional:

| Key | When absent |
|---|---|
| `environment` | the VMs are made with no `--environment` |
| `prelude` | `""` |
| `results` | `PSTACK_OUT` |
| `clean` | `""` |
| `warm` | `[]` |
| `snapshotType` | `default`, the boat type of the snapshot's build VM; boat sells `large` only from its $100 plan up |
| `setup` | `pstack vm snapshot` runs pstack's `src/boat-setup.sh` with pstack's own variables |

pstack's own variables are `GIT_NAME` and `GIT_EMAIL`, from this clone's git config, and `PSTACK_CHECKOUT`, the
config's `checkout`. `boat-setup.sh` installs git, jq and curl (with apt), Claude Code, Codex, agy and Tailscale, each
only when missing and Tailscale without joining a tailnet; it clones the bundle's `main` into `~/<checkout>`, sets the
VM's git identity and empties `~/job`. A `setup` the config sets is `{ script, prepare }`: its own script and a command
that prints `NAME=value` lines for it.

## Licence

MIT, in `LICENSE`, with the notices of the two MIT projects that the skills `dev-lead` and `dev-review` adapt.

## Developing pstack

`bun install`, then `bun run typecheck` and `bun test`. The tests use no real VM, host or account: boat, Tailscale and
the agents' command lines are stand-ins.
