#!/bin/bash
# One card's turns, in the repository's checkout on card/<id> (vm card: a worktree here, or a boat VM):
#   1. a build by the builder (Claude Code, Codex or agy, its model at <effort>) with dev-build, unless
#      the card is in a done/ folder already: a card built elsewhere gets its review alone; after a
#      build, each of the repository's checks (PSTACK_CHECKS, one shell line a line), and when one
#      fails one more turn of the builder's session to fix it, the checks not run again after it;
#   2. before each review, <main> merged into the card when the card does not hold it, with
#      --no-ff, never a rebase, so the commits reviewed keep their ids; a merge that conflicts is
#      resolved and committed by the builder's session, which reruns the card's own checks;
#   3. a review by a fresh Claude Code session (Opus at xhigh) with dev-review, in place, its prompt
#      naming each merge since the last review for `git show --remerge-diff`; its lenses run as
#      sub-agents, and its verdict is the last line of its reply alone. The build runs only the
#      card's own checks (the repository's rules for them, PSTACK_RULES), and the review judges the
#      diff and that output, running only what it needs to see red: the landing runs every check;
#   4. on CHANGES, a fix of the blocking findings alone by the build's session on the builder's
#      host (a new one when there was no build), then a review of the fix;
#   5. after two fix rounds, or four for a card whose front matter names a `risk` (security, auth,
#      data-loss or concurrency, which the board checks), it stops.
# The builder and the reviewer may start sub-agents, one level deep; a Claude turn's cost,
# total_cost_usd, is its session's, its sub-agents' included.
# Its files are in the job's folder, PSTACK_JOB (~/job by default), and each host's credentials in its
# <host>/ there: Claude's settings.json (its base URL and token, CLAUDE_CONFIG_DIR the folder) or its
# token (CLAUDE_CODE_OAUTH_TOKEN, with no ANTHROPIC_* variable), Codex's CODEX_HOME, agy's settings.json
# (its LLM gateway's URL and key); a host with none uses this machine's own sign-in. Only that host's
# turns get them, after the provider variables of that host the script inherited (none with Claude's
# token), which it unsets at its start: a check and a merge run with none. Every value of those
# files, a JSON string, a line's value after its `=` or a whole line, of 16 characters or more, prints
# as ***, so no log of the job's output holds one. Before the first turn, each of pstack's skills a boat
# job brought to the job's pstack/ folder, beside their LEDGER.md, is linked into the checkout's
# .agents/skills and .claude/skills where it holds no
# entry of that name, each link in .git/info/exclude. While a turn runs, a `working` line at most every
# 5 minutes its host writes events; each turn's result goes to the job's output, with its cost for Claude
# and its tokens for Codex and agy,
# and for a Codex turn that reported rate limits the fullest window's use and reset (`window <n>%,
# resets <time>`), which the runner reads into jobs.jsonl. Exit 0: the review passed; 2: CHANGES
# after the last fix round; 75: a turn hit a usage limit; 1: a turn failed, a refused sign-in named
# as `== <host>: the VM's sign-in was refused: pstack setup --reconfigure`.
#
# With `--diff <main>` it runs only a review of `git diff <main>...HEAD` before a fast landing: one
# turn of Claude Code (Opus at xhigh) with dev-review's checklist and the repository's guides
# (PSTACK_GUIDES), read-only, and exits 0 on PASS, 2 on CHANGES, 75 and 1 as above.
#
#   bash vm-card.sh <id> <base> <main> <effort> [<claude|codex|agy>/<model>]
#   bash vm-card.sh --diff <main>
set -u
mode=card
if [ "${1:-}" = --diff ]; then
  mode=diff id="" base=${2:?} main=$2 effort=xhigh builder=claude/opus
else
  id=$1 base=$2 main=$3 effort=$4 builder=${5:-claude/opus}
fi
host=${builder%%/*} model=${builder#*/}
job=${PSTACK_JOB:-$HOME/job}

# placed: each value of the hosts' credentials, the longest first.
# why: a shorter one, a model's name or "1h", is no secret and would mask ordinary words.
placed() {
  local file
  for file in "$job"/claude/* "$job"/codex/* "$job"/agy/*; do
    [ -f "$file" ] || continue
    jq -r '.. | strings' "$file" 2> /dev/null
    sed -E 's/^[^=]*=[[:space:]]*//; s/^"(.*)"[[:space:]]*$/\1/' "$file"
  done | awk 'length($0) >= 16' | sort -u | awk '{ print length($0) "\t" $0 }' | sort -rn | cut -f 2-
}

# why: boat keeps a VM process's output in a file there, so a value is masked before it leaves the script.
if [ -z "${PSTACK_MASKED:-}" ]; then
  mask=$(placed)
  PSTACK_MASKED=1 bash "$0" "$@" 2>&1 | PSTACK_MASK=$mask awk '
    BEGIN { n = split(ENVIRON["PSTACK_MASK"], value, "\n") }
    {
      line = $0
      for (i = 1; i <= n; i++) {
        shown = ""
        while ((at = index(line, value[i])) > 0) {
          shown = shown substr(line, 1, at - 1) "***"
          line = substr(line, at + length(value[i]))
        }
        line = shown line
      }
      print line
      fflush()
    }'
  exit "${PIPESTATUS[0]}"
fi

claude_env="" codex_env="" agy_env=""
for name in $(compgen -e); do
  case $name in
    ANTHROPIC_* | CLAUDE_CODE_OAUTH_TOKEN | CLAUDE_CONFIG_DIR) claude_env+="export $name=$(printf %q "${!name}");" ;;
    OPENAI_* | CODEX_*) codex_env+="export $name=$(printf %q "${!name}");" ;;
    GEMINI_* | AGY_*) agy_env+="export $name=$(printf %q "${!name}");" ;;
    OPENROUTER_API_KEY | LLMGATEWAY_API_KEY | DEEPSEEK_API_KEY | MOONSHOT_API_KEY | MISTRAL_API_KEY | XAI_API_KEY | OPENCODE_API_KEY) ;;
    *) continue ;;
  esac
  unset "$name"
done
settings="$job/claude/settings.json"
if [ -f "$settings" ]; then
  url=$(jq -er '.env.ANTHROPIC_BASE_URL' "$settings") || exit 1
  key=$(jq -er '.env.ANTHROPIC_AUTH_TOKEN' "$settings") || exit 1
  claude_env+="unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN; export CLAUDE_CONFIG_DIR=$(printf %q "$job/claude") ANTHROPIC_BASE_URL=$(printf %q "$url") ANTHROPIC_AUTH_TOKEN=$(printf %q "$key");"
fi
if [ -f "$job/claude/token" ]; then
  claude_env="export CLAUDE_CODE_OAUTH_TOKEN=$(printf %q "$(cat "$job/claude/token")");"
fi
if [ -d "$job/codex" ]; then codex_env+="export CODEX_HOME=$(printf %q "$job/codex");"; fi
gateway="$job/agy/settings.json"
if [ -f "$gateway" ]; then
  url=$(jq -er '.env.AGY_LLM_GATEWAY_URL' "$gateway") || exit 1
  key=$(jq -er '.env.AGY_LLM_GATEWAY_API_KEY' "$gateway") || exit 1
  agy_env+="export AGY_LLM_GATEWAY_URL=$(printf %q "$url") AGY_LLM_GATEWAY_API_KEY=$(printf %q "$key") AGY_LLM_GATEWAY_WIRE_PROTOCOL=openai;"
fi
unset url key

# signed_in <host> <command>...: <command> with that host's credentials and provider variables alone.
signed_in() {
  local exports
  case $1 in
    claude) exports=$claude_env ;;
    codex) exports=$codex_env ;;
    agy) exports=$agy_env ;;
  esac
  shift
  (eval "$exports" && exec "$@")
}

export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 AGY_CLI_DISABLE_AUTO_UPDATE=1
exclude=$(git rev-parse --git-path info/exclude)
for skill in "$job"/pstack/skills/*/; do
  [ -d "$skill" ] || continue
  for folder in .agents/skills .claude/skills; do
    link="$folder/$(basename "$skill")"
    [ -e "$link" ] || [ -L "$link" ] || {
      mkdir -p "$folder" "$(dirname "$exclude")" && echo "/$link" >> "$exclude" && ln -s "${skill%/}" "$link"
    }
  done
done

# failed <name> <messages> <host>: a failed turn's errors, then exit 75 when its messages or stderr
# name a usage limit, else 1, naming <host>'s sign-in as refused when they name an authentication
# error, a 401 or an expired OAuth token. The messages are the failure's own text, never a transcript
# or an event's numbers (a token count can hold 429), and 429 and 401 count only as an HTTP status.
failed() {
  tail -n 20 "$job/$1.err"
  if grep -qiE 'usage limit|rate.?limit|limit reached|(status|code|error|http)[^0-9a-z]{0,3}429|429 too many' \
    "$2" "$job/$1.err"; then exit 75; fi
  if grep -qiE 'authentication_error|oauth token (has )?expired|(status|code|error|http)[^0-9a-z]{0,3}401|401 unauthorized' \
    "$2" "$job/$1.err"; then echo "== $3: the VM's sign-in was refused: pstack setup --reconfigure"; fi
  exit 1
}

# progress <name>: copies a turn's events from stdin to stdout and, at most once every 5 minutes while
# they arrive, prints `== <name>: working, <n> min` to the job's output, so a turn whose host stops
# writing leaves the job's log silent (vm health).
progress() {
  local line start=$SECONDS last=$SECONDS
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line"
    if [ $((SECONDS - last)) -ge 300 ]; then
      last=$SECONDS
      echo "== $1: working, $(((SECONDS - start) / 60)) min" >&2
    fi
  done
}

# turn <name> <model> <effort> <claude arguments>...: one claude -p turn, its events streamed into
# $job/<name>.jsonl and its result event into $job/<name>.json; its result and cost printed.
turn() {
  local name=$1 turn_model=$2 level=$3
  shift 3
  local out="$job/$name.json"
  signed_in claude claude -p "$@" --model "$turn_model" --effort "$level" \
    --permission-mode bypassPermissions --output-format stream-json --verbose \
    2> "$job/$name.err" | progress "$name" > "$job/$name.jsonl"
  local code=${PIPESTATUS[0]}
  jq -cRn 'last(inputs | fromjson? | objects | select(.type == "result")) // empty' \
    "$job/$name.jsonl" > "$out"
  printf '\n== %s: exit %s, $%s, %s turns\n' "$name" "$code" \
    "$(jq -r '.total_cost_usd // 0' "$out" 2>/dev/null)" "$(jq -r '.num_turns // "?"' "$out" 2>/dev/null)"
  jq -r '.result // empty' "$out" 2>/dev/null | tail -n 60
  if [ "$code" -ne 0 ] || [ "$(jq -r '.is_error // false' "$out" 2>/dev/null)" = true ]; then
    jq -r '.result // empty' "$out" > "$job/$name.failure" 2>/dev/null
    failed "$name" "$job/$name.failure" claude
  fi
}

# codex_turn <name> <prompt>: one codex exec turn of the builder, resuming $session when set; its
# tokens and final message printed, the message read from its events. Its stdin is /dev/null, since
# codex exec reads a stdin that is not a terminal as more of the prompt.
codex_turn() {
  local name=$1 prompt=$2
  local out="$job/$name.jsonl"
  if [ -n "$session" ]; then set -- exec resume "$session"; else set -- exec; fi
  signed_in codex codex "$@" --json --dangerously-bypass-approvals-and-sandbox -m "$model" \
    -c "model_reasoning_effort=$effort" "$prompt" \
    < /dev/null 2> "$job/$name.err" | progress "$name" > "$out"
  local code=${PIPESTATUS[0]}
  printf '\n== %s: exit %s, %s%s\n' "$name" "$code" "$(jq -rRn '[inputs | fromjson? |
    select(.type == "turn.completed") | .usage] | "\(map(.input_tokens // 0) | add // 0) input tokens (\(map(.cached_input_tokens // 0) | add // 0) cached), \(map(.output_tokens // 0) | add // 0) output tokens"' "$out")" \
    "$(jq -rRn '[inputs | fromjson? | .. | objects | select(has("rate_limits")) | .rate_limits | objects] | last
    | select(. != null) | [.primary, .secondary] | map(objects) | max_by(.used_percent // 0) | select(. != null)
    | ", window \(.used_percent // 0)%" + ((.resets_at // (if .resets_in_seconds then now + .resets_in_seconds else null end))
    | if . then ", resets \(floor | todate)" else "" end)' "$out")"
  # why: codex 0.169's own -o write fails by chance on a turn of several messages, and exits 1
  jq -rRn '[inputs | fromjson? | select(.type == "item.completed" and .item.type == "agent_message") |
    .item.text] | last // empty' "$out" | tail -n 60
  if [ "$code" -ne 0 ] || jq -eRn 'any(inputs | fromjson? | .type == "turn.failed"; .)' "$out" > /dev/null; then
    jq -rRn 'inputs | fromjson? | select(.type == "turn.failed" or .type == "error") |
      .error.message // .message // empty' "$out" > "$job/$name.failure"
    cat "$job/$name.failure"
    failed "$name" "$job/$name.failure" codex
  fi
}

# agy_turn <name> <prompt>: one agy -p turn of the builder, resuming $session when set; its tokens and
# final message printed. Its stdin is /dev/null, as for codex_turn.
# why: agy sends a gateway the model's base name alone, so the hub's model alias sets its effort.
agy_turn() {
  local name=$1 prompt=$2
  local out="$job/$name.jsonl" result="$job/$name.json"
  if [ -n "$session" ]; then set -- --conversation "$session"; else set --; fi
  signed_in agy agy -p "$prompt" "$@" --model "$model" --effort "$effort" \
    --dangerously-skip-permissions --output-format stream-json \
    < /dev/null 2> "$job/$name.err" | progress "$name" > "$out"
  local code=${PIPESTATUS[0]}
  jq -cRn 'last(inputs | fromjson? | select(.event == "result") | .result) // empty' "$out" > "$result"
  printf '\n== %s: exit %s, %s\n' "$name" "$code" "$(jq -r '.usage // {} | "\(.input_tokens // 0) input tokens (\(.cache_read_tokens // 0) cached), \(.output_tokens // 0) output tokens"' "$result" 2>/dev/null)"
  jq -r '.response // empty' "$result" 2>/dev/null | tail -n 60
  if [ "$code" -ne 0 ] || [ "$(jq -r '.status // empty' "$result" 2>/dev/null)" != SUCCESS ]; then
    jq -r '.error // empty' "$result" > "$job/$name.failure" 2>/dev/null
    failed "$name" "$job/$name.failure" agy
  fi
}

# builder_turn <name> <prompt>: a turn of the builder, in its session when there is one, else a new
# session, which becomes $session.
builder_turn() {
  local name=$1 prompt=$2
  if [ "$host" = codex ]; then
    codex_turn "$name" "$prompt"
    [ -n "$session" ] ||
      session=$(jq -rRn 'first(inputs | fromjson? | select(.type == "thread.started") | .thread_id) // empty' "$job/$name.jsonl")
  elif [ "$host" = agy ]; then
    agy_turn "$name" "$prompt"
    [ -n "$session" ] || session=$(jq -r '.conversation_id // empty' "$job/$name.json")
  elif [ -n "$session" ]; then
    turn "$name" "$model" "$effort" --resume "$session" "$prompt"
  else
    turn "$name" "$model" "$effort" "$prompt"
    session=$(jq -r '.session_id // empty' "$job/$name.json")
  fi
}

rules=${PSTACK_RULES:-"- Run only your card's own checks, red first and green after each step.
- Never run the whole suite, the gate, a real host or anything that spends credits."}

build_prompt="Build the card \`$id\` of this repository's .dev/ ledger with the dev-build skill.
You are in this repository's checkout, on the branch card/$id cut from $base. The card is picked
and its branch claimed, so of the skill's Pick step do only its citation recheck, and skip Claim,
Keep up, and Review and merge: this script merges main, and a reviewer runs after you. The branch may hold commits from an earlier run: continue from them. If the card is already
in a done/ folder with a ## Result, check that its acceptance holds, fix only what does not, and
stop.
- Read the card, the AGENTS.md of each place it touches, and from its feature's PLAN.md only the
  Decisions that govern it, never the whole plan.
- A fix starts with its failing scenario.
$rules
- Commit in small steps, each message ending with the trailer \`Card: $id\`.
- Never edit PLAN.md or ROADMAP.md, and never push. Never sleep or poll.
- Use sub-agents where the card's parts are independent, one level deep: a sub-agent starts none
  of its own. A split that suits most cards: one reads the code and the guides the card names and
  reports; one writes the failing scenario; one updates the docs and specs. Each sub-agent edits
  only files no other sub-agent edits. You implement, integrate their work and run the checks.
- When done, git mv the card to its done/ folder with a ## Result (commits, what changed, each
  check you ran with its command and its output's pass and fail counts, known gaps) and commit it.
End with a report of at most 15 lines."

review_prompt() {
  local since=$1 merges
  merges=$(git log --first-parent --merges --format=%H "$since..HEAD" | tr '\n' ' ')
  printf '%s' "Review the card \`$id\` with the dev-review skill, in place: this checkout, branch
card/$id at HEAD, base $base (git diff $base...HEAD). Do not fetch, add a worktree or change code."
  if [ "$since" != "$base" ]; then
    printf '%s' " This is a re-review: read the card's last ## Review block, then the fix commits
since $since (git diff $since..HEAD); judge whether each blocking finding is fixed everywhere it named
and nothing new broke, and mutate only the assertions the fix added or whose guarded code it changed."
  fi
  if [ -n "$merges" ]; then
    printf '%s' " The card took main in by the merges ${merges% }: review only how each resolved
its conflicts, with git show --remerge-diff <merge>; main's own changes are not the card's."
  fi
  printf '%s' "
Run the review's lenses in parallel sub-agents, one level deep: a sub-agent starts none of its
own, uses no review skill and writes no verdict. A lens changes no file in this checkout: the tests lens
sees a new assertion red in a copy of its own (git worktree add at the tip, removed after). The lenses: correctness and design; the tests
(each acceptance line shown, each new assertion seen red); the card's acceptance and its plan's
Decisions; the docs and specs. Read the diff yourself, and rule on every finding they report.
Judge from the diff, the card and the builder's check output in its ## Result; run only what
you need to see a claim red, a scenario the card names or a mutation in the tests lens's copy,
never the whole suite, a typecheck or the gate, which the landing runs, or anything that spends
credits. You still pass or block on your own. Append the one ## Review block
(dev-review, Verdict) to the card file and commit only that file as \`docs(dev): review of $id\`. End with exactly one line, the last of
your reply and only your own: REVIEW-VERDICT: PASS or REVIEW-VERDICT: CHANGES."
}

fix_prompt="The review asks for changes: its findings are in the last ## Review block of the card
file, at HEAD; check each against the code first. Fix only the blocking findings, each at every
place its rule is broken (git grep), the rule held in one place; a should goes to the card's
## Result or one follow-up card; a nit is optional; decline extra tests, guards or compatibility
work the card does not need. Run the scenarios that pin what you change, commit with the trailer
\`Card: $id\` and keep the card's ## Result true. You may use sub-agents as the build does, one
level deep, each editing files no other edits. End with a report of at most 10 lines."

merge_prompt="Merging main ($main) into card/$id conflicts: git status names the files. Resolve
each conflict in this checkout so that both what main changed and what the card changes hold,
never by a rebase or by dropping either side. Run the card's own checks (its typechecks and
the scenarios that pin the files you resolved), then commit the merge with git commit --no-edit,
whose message ends with the trailer \`Card: $id\`. Change nothing else. End with a report of at
most 5 lines."

diff_prompt="Review the change \`git diff $main...HEAD\` with the dev-review skill's checklist${PSTACK_GUIDES:+
($PSTACK_GUIDES)}, before it lands on main
through the fast lane: this checkout at HEAD. A commit's \`Card: <id>\` line names its card, whose acceptance the change meets too. Read-only:
change no file, commit nothing, do not fetch. The change is small: read the diff yourself, and run
only what you need to see a doubt red, never a typecheck or the whole suite, which the landing
runs, or anything that spends credits. List your findings, each blocking, should or nit, then end with exactly one line,
the last of your reply: REVIEW-VERDICT: PASS or REVIEW-VERDICT: CHANGES."

# checks_turn: each of the repository's checks after the build, its output in $job/check-<n>.out; when one
# fails, one turn of the builder's session to fix it.
checks_turn() {
  local failing="" n=0 check
  while IFS= read -r check; do
    [ -n "$check" ] || continue
    n=$((n + 1))
    bash -c "$check" < /dev/null > "$job/check-$n.out" 2>&1 ||
      failing="$failing${failing:+, }$check ($job/check-$n.out)"
  done <<< "${PSTACK_CHECKS:-}"
  if [ -z "$failing" ]; then
    echo "== $id: the checks after the build pass"
    return
  fi
  echo "== $id: after the build, $failing failed"
  builder_turn checks "After your build, $failing failed, as the landing's checks would: the file
named after each holds its output. Fix what it names, run the check again until it passes, and
commit with the trailer \`Card: $id\`. Change nothing else. End with a report of at most 5 lines."
}

# verdict <name>: the verdict of review turn <name>, the reply's last line alone, so a verdict quoted above it decides
# nothing.
verdict() {
  jq -r '.result // ""' "$job/$1.json" | awk 'NF { last = $0 } END { print last }' |
    grep -oE 'REVIEW-VERDICT: (PASS|CHANGES)'
}

if [ "$mode" = diff ]; then
  turn review opus "$effort" "$diff_prompt"
  if [ "$(verdict review)" = "REVIEW-VERDICT: PASS" ]; then
    echo "== the change since $main: PASS at $(git rev-parse --short HEAD)"
    exit 0
  fi
  echo "== the change since $main: CHANGES at $(git rev-parse --short HEAD)"
  exit 2
fi

# keep_up <round>: main merged into the card when the card does not hold it, by the builder's
# session on a conflict; exits 1 when the merge is not committed after that turn.
keep_up() {
  if git merge-base --is-ancestor "$main" HEAD; then return; fi
  if git merge -q --no-ff -m "Merge main into card/$id" -m "Card: $id" "$main" > "$job/merge-$1.out" 2>&1; then
    echo "== $id: merged main $(git rev-parse --short "$main") at $(git rev-parse --short HEAD)"
    return
  fi
  echo "== $id: merging main conflicts in $(git diff --name-only --diff-filter=U | tr '\n' ' ')"
  builder_turn "merge-$1" "$merge_prompt"
  if git rev-parse -q --verify MERGE_HEAD > /dev/null || ! git merge-base --is-ancestor "$main" HEAD; then
    echo "== $id: the merge of main is not committed after the builder's turn"
    exit 1
  fi
  echo "== $id: merged main $(git rev-parse --short "$main") at $(git rev-parse --short HEAD), its conflicts resolved"
}

session=""
if git ls-files | grep -q "/done/$id\.md$"; then
  echo "== $id: closed already, so the review alone"
else
  builder_turn build "$build_prompt"
  checks_turn
fi
card_file=$(git ls-files -- .dev | grep -E "(^|/)$id\.md$" | head -n 1)
risk=$(awk 'NR == 1 && $0 == "---" { front = 1; next }
  front && $0 == "---" { exit }
  front && sub(/^risk: */, "") { print; exit }' "$card_file" 2> /dev/null)
fixes=2
if [ -n "$risk" ]; then fixes=4; fi
since=$base
round=1
while :; do
  keep_up "$round"
  reviewed=$(git rev-parse HEAD)
  turn "review-$round" opus xhigh "$(review_prompt "$since")"
  # A lens sub-agent's own verdict, quoted above the reply's last line, decides nothing.
  if [ "$(verdict "review-$round")" = "REVIEW-VERDICT: PASS" ]; then
    echo "== $id: PASS at $(git rev-parse --short HEAD)"
    exit 0
  fi
  if [ "$round" -gt "$fixes" ]; then
    echo "== $id: CHANGES after $fixes fix rounds, at $(git rev-parse --short HEAD)"
    exit 2
  fi
  if [ -n "$session" ]; then
    builder_turn "fix-$round" "$fix_prompt"
  else
    builder_turn "fix-$round" "$build_prompt

$fix_prompt"
  fi
  since=$reviewed
  round=$((round + 1))
done
