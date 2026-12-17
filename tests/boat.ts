export const UNDER_BUDGET = JSON.stringify({
  canStart: true,
  nextStartDollars: 0,
  packBalanceDollars: 40,
  starts: { day: { used: 0, limit: 840 } },
})

export function standInBoat(checkout: string, mapped: readonly string[] = []): string {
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
case "$1" in
  list)
    if [ -f "$state/list-fails" ]; then cat "$state/list-fails"; exit 1; fi
    if [ -f "$state/list" ]; then cat "$state/list"; else echo '[]'; fi ;;
  new)
    while [ $# -gt 1 ]; do if [ "$1" = --name ]; then name="$2"; fi; shift; done
    id="$name"
    rm -rf "$state/$id"; cp -R "$state/vm" "$state/$id"
    listed 'return [...all.filter((vm) => vm.id !== a), { id: a, name: a, state: "idle" }]' "$id"
    echo "{\"event\":\"ready\",\"id\":\"$id\"}" ;;
  ssh)
    case "$4" in *base64*) if [ -f "$state/lose-out/$2" ]; then exit 255; fi ;; esac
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
        env -i HOME="$state/$vm" PATH=/usr/bin:/bin BOAT_STATE="$state" "$@" > "$state/$vm/job/output" 2>&1
        mkdir -p "$state/$vm/.ascii/processes"; cp "$state/$vm/job/output" "$state/$vm/.ascii/processes/42.log"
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
    OUT="$state/$2/job/output" EXIT="$state/$2/job/exit" "$BOAT_BUN" -e '
      const { readFileSync } = require("node:fs")
      const frame = (value) => console.log(JSON.stringify(value))
      frame({ type: "stdout", data: readFileSync(process.env.OUT, "utf8") })
      frame({ type: "exit", exitCode: Number(readFileSync(process.env.EXIT, "utf8")) })' ;;
  usage) echo '{}' ;;
  limits) cat "$state/limits" 2>/dev/null || echo '${UNDER_BUDGET}' ;;
  wallet) cat "$state/wallet" 2>/dev/null || echo '{}' ;;
  delete)
    if [ -f "$state/keep-vm/$2" ]; then exit 1; fi
    listed 'return all.filter((vm) => vm.id !== a)' "$2" ;;
esac
`
}
