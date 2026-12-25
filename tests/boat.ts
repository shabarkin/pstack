import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const UNDER_BUDGET = JSON.stringify({
  canStart: true,
  nextStartDollars: 0,
  packBalanceDollars: 40,
  starts: { day: { used: 0, limit: 840 } },
})

// why: the variables `boat ai push --help` says boat reads from its environment and pushes to a VM.
const PROVIDER_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "LLMGATEWAY_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "OPENCODE_API_KEY",
  "GEMINI_API_KEY",
] as const

export const SS = String.raw`#!/bin/sh
for held in "$HOME"/listen/*; do
  if [ -f "$held" ] && kill -0 "$(cat "$held")" 2>/dev/null; then
    printf 'LISTEN 0      128      127.0.0.1:%s      0.0.0.0:*    users:(("sshd",pid=%s,fd=9))\n' "$(basename "$held")" "$(cat "$held")"
  fi
done
`

// why: the stand-in VM is this machine, so its 127.0.0.1:<port> answers only while a forward's listener holds it there.
export const standInCurl = (): string => String.raw`#!/bin/sh
config=$(cat)
port=$(printf '%s\n' "$config" | sed -n 's|^url = "http://127\.0\.0\.1:\([0-9]*\)/.*|\1|p')
held="$HOME/listen/$port"
if [ -z "$port" ] || [ ! -f "$held" ] || ! kill -0 "$(cat "$held")" 2>/dev/null; then
  echo "curl: (7) Failed to connect to 127.0.0.1 port $port" >&2; printf 000; exit 7
fi
echo "$port $(cat "$held")" >> "$BOAT_STATE/probes"
if [ -f "$BOAT_STATE/probe-answers" ]; then cat "$BOAT_STATE/probe-answers"; exit 0; fi
printf '%s\n' "$config" | exec ${Bun.which("curl") ?? "curl"} "$@"
`

export const forwarding = (state: string): readonly number[] => {
  const folder = join(state, "forwards")
  return (existsSync(folder) ? readdirSync(folder) : []).map(Number).filter((pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })
}

export const forwardsStopped = (state: string): readonly string[] => {
  const file = join(state, "forward-stops")
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

export function standInBoat(
  checkout: string,
  mapped: readonly string[] = [],
  prepared = "a-snapshot",
): string {
  const home = `/home/user/${checkout}`
  const files = mapped.map((path) => ` -e "s|${path}|$state/$vm${path}|g"`).join("")
  const inScripts =
    files === ""
      ? ""
      : String.raw`
        for f in "$state/$vm/job/in/"*.sh; do
          if [ -f "$f" ]; then sed${files} "$f" > "$f.tmp"; mv "$f.tmp" "$f"; fi
        done`
  return String.raw`
state="$BOAT_STATE"
# listed <js> [<a>] [<b>]: runs <js> on the VMs of list as \`all\`, with <a> and <b> as \`a\` and \`b\`, under a lock,
# and writes what it gives back.
listed() {
  tries=0
  while ! mkdir "$state/list.lock" 2>/dev/null; do
    holder=$(cat "$state/list.lock/pid" 2>/dev/null)
    tries=$((tries + 1))
    if { [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; } || [ "$tries" -ge 40 ]; then
      rm -rf "$state/list.lock"
      tries=0
    else
      sleep 0.05
    fi
  done
  printf '%s\n' "$$" > "$state/list.lock/pid"
  "$BOAT_BUN" -e '
    const { existsSync, readFileSync, renameSync, writeFileSync } = require("node:fs")
    const [file, body, a, b] = process.argv.slice(1)
    const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []
    const part = file + "." + process.pid + ".tmp"
    writeFileSync(part, JSON.stringify(new Function("all", "a", "b", body)(all, a, b)))
    renameSync(part, file)' "$state/list" "$1" "$2" "$3"
  rm -rf "$state/list.lock"
}
printf '%s\n' "$*" >> "$state/args"
env | grep -oE '^(${PROVIDER_KEYS.join("|")})=' | sed "s/=\$/ in $1/" >> "$state/keys"
case "$1" in
  --version) if [ -f "$state/version" ]; then cat "$state/version"; else echo "boat 1.0.180"; fi ;;
  status) if [ -f "$state/signed-out" ]; then echo "not signed in" >&2; exit 1; fi ;;
  list)
    if [ -f "$state/list-fails" ]; then cat "$state/list-fails"; exit 1; fi
    label=""; while [ $# -gt 1 ]; do if [ "$1" = --label ]; then label="$2"; fi; shift; done
    if [ -n "$label" ]; then
      "$BOAT_BUN" -e '
        const { existsSync, readFileSync } = require("node:fs")
        const [file, label] = process.argv.slice(1)
        const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []
        console.log(JSON.stringify(all.filter((vm) => (vm.labels ?? []).includes(label))))' "$state/list" "$label"
    elif [ -f "$state/list" ]; then cat "$state/list"; else echo '[]'; fi ;;
  new)
    from=""; label=""
    while [ $# -gt 1 ]; do
      case "$1" in --name) name="$2" ;; --from) from="$2" ;; --label) label="$2" ;; esac
      shift
    done
    id="$name"
    # why: the prepared vm folder is a fresh VM, and the saved snapshot ${prepared} until a snapshot saves that name.
    if [ -z "$from" ]; then tree="$state/vm"
    elif [ -d "$state/saved/$from" ]; then tree="$state/saved/$from"
    elif [ "$from" = ${prepared} ] && [ -d "$state/vm" ]; then tree="$state/vm"
    else echo "no saved snapshot named $from" >&2; exit 1; fi
    rm -rf "$state/$id"; mkdir -p "$state/$id"; if [ -d "$tree" ]; then cp -R "$tree/." "$state/$id"; fi
    listed 'return [...all.filter((vm) => vm.id !== a), { id: a, name: a, state: "idle", ...(b ? { labels: [b] } : {}) }]' "$id" "$label"
    echo "{\"event\":\"ready\",\"id\":\"$id\"}" ;;
  snapshot) mkdir -p "$state/saved"; rm -rf "$state/saved/$3"; cp -R "$state/$2" "$state/saved/$3" ;;
  snapshots)
    sep=""; printf '{"named":['
    for saved in $({ if [ -d "$state/vm" ]; then echo ${prepared}; fi; ls "$state/saved" 2>/dev/null; } | sort -u); do
      printf '%s{"name":"%s","status":"ready"}' "$sep" "$saved"; sep=","
    done
    echo '],"snapshots":[{"id":"fs-1","status":"ready"}]}' ;;
  ssh)
    case "$4" in *"base64 |"* | *"base64 <"*) if [ -f "$state/lose-out/$2" ]; then exit 255; fi ;; esac
    case "$4" in *job/secrets*) if [ -f "$state/lose-secrets/$2" ]; then cat > /dev/null; HOME="$state/$2" exec bash -c "$4" < /dev/null; fi ;; esac
    HOME="$state/$2" exec bash -c "$4" ;;
  exec)
    if [ "$3" = "--kill" ]; then [ ! -f "$state/kill-fails/$2" ]; exit; fi
    if [ "$3" = "--detach" ]; then
      tail -n 1 "$state/$2/job/run.sh" >> "$state/commands"
      if [ ! -f "$state/frames/$2" ]; then
        vm="$2"
        sed -e "s|'/home/user/job/in/|'$state/$vm/job/in/|g" \
          -e "s|'/home/user/job/card\.sh'|'$state/$vm/job/card.sh'|g" \
          -e "s|'/home/user/job/go\.sh'|'$state/$vm/job/go.sh'|g" \
          -e "s|'${home}/|'$state/$vm/${checkout}/|g" \
          -e "s|'${home}'|'$state/$vm/${checkout}'|g" \
          -e 's|/dev/fd/|/dev/null/fd/|g' -e 's|/proc/self/fd/|/dev/null/fd/|g' \
          "$state/$vm/job/run.sh" > "$state/$vm/job/run.tmp"
        mv "$state/$vm/job/run.tmp" "$state/$vm/job/run.sh"${inScripts}
        while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done; shift
        n=$#; i=0
        while [ "$i" -lt "$n" ]; do
          a="$1"; shift
          set -- "$@" "$(printf %s "$a" | sed \
            -e "s|^/home/user/job/in/|$state/$vm/job/in/|" \
            -e "s|^/home/user/job/card\.sh$|$state/$vm/job/card.sh|" \
            -e "s|^/home/user/job/go\.sh$|$state/$vm/job/go.sh|" \
            -e "s|^${home}/|$state/$vm/${checkout}/|" \
            -e "s|^${home}$|$state/$vm/${checkout}|")"
          i=$((i + 1))
        done
        mkdir -p "$state/$vm/.ascii/processes"
        env -i HOME="$state/$vm" PATH=/usr/bin:/bin BOAT_STATE="$state" "$@" > "$state/$vm/.ascii/processes/42.log" 2>&1
      fi
      echo '{"pid":42}'; exit 0
    fi
    if [ -f "$state/interrupt/$2" ]; then
      listed 'return [{ id: a, name: a }]' "$2"
      lander=$(ps -o ppid= -p "$PPID" | tr -d ' ')
      kill -TERM "$lander"
      while kill -0 "$lander" 2>/dev/null; do sleep 0.1; done
      exit 1
    fi
    if [ -f "$state/frames/$2" ]; then
      if [ -f "$state/hold/$2" ]; then
        head -n 1 "$state/frames/$2"
        while [ -f "$state/hold/$2" ]; do sleep 0.1; done
        tail -n +2 "$state/frames/$2"; exit 0
      fi
      cat "$state/frames/$2"; exit 0
    fi
    OUT="$state/$2/.ascii/processes/42.log" EXIT="$state/$2/job/exit" "$BOAT_BUN" -e '
      const { readFileSync } = require("node:fs")
      const frame = (value) => console.log(JSON.stringify(value))
      frame({ type: "stdout", data: readFileSync(process.env.OUT, "utf8") })
      frame({ type: "exit", exitCode: Number(readFileSync(process.env.EXIT, "utf8")) })' ;;
  info)
    if [ -f "$state/shared" ]; then shown=shared; else shown=private; fi
    echo "{\"sandbox\":{\"id\":\"$2\",\"visibility\":\"$shown\"}}" ;;
  usage) echo '{}' ;;
  limits)
    if [ -f "$state/limits-fails" ]; then echo "boat could not reach its server" >&2; exit 1; fi
    cat "$state/limits" 2>/dev/null || echo '${UNDER_BUDGET}' ;;
  wallet) cat "$state/wallet" 2>/dev/null || echo '{}' ;;
  forward)
    vm="$2"; port=""
    while [ $# -gt 1 ]; do if [ "$1" = --local ]; then port="$2"; fi; shift; done
    held="$state/$vm/listen/$port"
    if [ -f "$held" ] && kill -0 "$(cat "$held")" 2>/dev/null; then echo "127.0.0.1:$port is in use in $vm" >&2; exit 1; fi
    mkdir -p "$state/$vm/listen" "$state/forwards"
    echo "$$" > "$state/forwards/$$"
    # why: the VM's end of a forward lives while its VM is listed, past the forward's own exit, as a dead tunnel's does.
    (trap 'exit 0' TERM; while grep -qF "\"$vm\"" "$state/list" 2>/dev/null; do sleep 0.1; done) &
    listener=$!
    echo "$listener" > "$held"
    trap 'echo "$$" >> "$state/forward-stops"; kill "$listener" 2>/dev/null; exit 0' TERM
    while kill -0 "$listener" 2>/dev/null; do
      if [ -f "$state/forward-exits/$vm" ] && [ "$(cat "$state/$vm/job/forward.pid" 2>/dev/null)" = "$listener" ]; then
        if [ "$(cat "$state/forward-exits/$vm")" = once ]; then rm -f "$state/forward-exits/$vm"; fi
        exit 255
      fi
      sleep 0.1
    done
    exit 255 ;;
  delete)
    if [ -f "$state/keep-vm/$2" ]; then exit 1; fi
    listed 'return all.filter((vm) => vm.id !== a)' "$2" ;;
esac
`
}
