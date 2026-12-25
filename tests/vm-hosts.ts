export const CLAUDE = String.raw`#!/bin/sh
case "$*" in
  *dev-build*) role=dev-build said=built ;;
  *dev-review*) role=dev-review said="REVIEW-VERDICT: PASS" ;;
  *) role=none said=fixed ;;
esac
skill=$(cd -P ".claude/skills/$role" 2>/dev/null && pwd)
if [ -z "$skill" ] || [ ! -f "$skill/SKILL.md" ]; then
  echo '{"type":"result","is_error":true,"result":"no skill","session_id":"s","total_cost_usd":0,"num_turns":1}'
  exit 1
fi
mkdir -p "$HOME/read" "$HOME/seen"
env >> "$HOME/seen/claude.env"
who=$ANTHROPIC_AUTH_TOKEN
[ -n "$who" ] || who=$CLAUDE_CODE_OAUTH_TOKEN
[ -n "$who" ] || who=nobody
echo "signed in as $who" >&2
cp "$skill/SKILL.md" "$HOME/read/$role.skill"
ledger=$(dirname "$(dirname "$skill")")/LEDGER.md
if [ -f "$ledger" ]; then cp "$ledger" "$HOME/read/$role.ledger"; fi
if [ "$role" = dev-build ] && [ -f .dev/todo/demo.md ]; then
  mkdir -p .dev/done && git mv .dev/todo/demo.md .dev/done/demo.md
  printf '\n## Result\n\nBuilt on the VM.\n' >> .dev/done/demo.md
  git add -A && git commit -q -m "docs(dev): the demo card is built" -m "Card: demo"
fi
printf '{"type":"result","result":"signed in as %s\\n%s","session_id":"s","total_cost_usd":0.5,"num_turns":3}\n' "$who" "$said"
`

export const SUDO = String.raw`#!/bin/sh
if [ "$1" = -n ]; then shift; fi
printf '%s\n' "$*" >> "$BOAT_STATE/sudo"
for arg in "$@"; do
  case "$arg" in --auth-key=file:*) cat "$(echo "$arg" | cut -d: -f2-)" > "$BOAT_STATE/auth-key" ;; esac
done
exec "$@"
`
