import { fail, type Serving, say, serve, tail } from "./step"
import { boatEnv, probe, shLine } from "./vm"

const STARTS = 5
const AGAIN_MS = 5_000
const UP_MS = 30_000
const HELD_ELSEWHERE = 3

const LISTENER = String.raw`listener() {
  if command -v ss >/dev/null 2>&1; then
    sudo -n ss -Hltnp | awk -v p=":$1" 'substr($4, length($4) - length(p) + 1) == p' | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1
  else
    inode=$(awk -v p="$(printf ':%04X' "$1")" '$4 == "0A" && substr($2, length($2) - 4) == p { print $10; exit }' /proc/net/tcp /proc/net/tcp6 2>/dev/null)
    if [ -n "$inode" ]; then sudo -n find /proc -maxdepth 3 -path '/proc/[0-9]*/fd/*' -lname "socket:\[$inode\]" -print -quit 2>/dev/null | cut -d/ -f3; fi
  fi
}
`

const LOOK = `${LISTENER}listener "$1"`

const RECORD = `echo "$1" > "$HOME/job/forward.pid"`

const FREE = String.raw`${LISTENER}pid=$(listener "$1")
test -n "$pid" || exit 0
if [ "$pid" != "$(cat "$HOME/job/forward.pid" 2>/dev/null)" ]; then
  name=$(cat "/proc/$pid/comm" 2>/dev/null || ps -o comm= -p "$pid" 2>/dev/null)
  echo "$pid ${"$"}{name##*/}"
  exit ${HELD_ELSEWHERE}
fi
sudo -n kill "$pid"
i=0
while [ -n "$(listener "$1")" ]; do
  i=$((i + 1))
  if [ "$i" -gt 50 ]; then echo "$pid"; exit 1; fi
  sleep 0.1
done`

export interface Keeper {
  readonly failed: Promise<never>
  stop(): Promise<void>
}

const never = (): Promise<never> => new Promise<never>(() => {})

export async function keep(vm: string, port: number): Promise<Keeper> {
  const local = String(port)
  const onVm = (label: string, body: string, arg = local) => probe(label, vm, shLine(body, [arg]))
  let stopping = false
  let starts = 0
  let current: Serving | undefined

  const free = async (): Promise<void> => {
    const ran = await onVm("the forward's port", FREE)
    if (ran.code === 0) return
    const [pid = "", ...name] = ran.stdout.trim().split(" ")
    if (ran.code === HELD_ELSEWHERE) {
      fail(
        `127.0.0.1:${port} on ${vm} is held by ${name.join(" ") || "a process"} (pid ${pid}), no listener of this job's forward: stop it, or name another port with pstack setup --hub forward --port <n>`,
      )
    }
    fail(
      `could not free 127.0.0.1:${port} on ${vm} (exit ${ran.code}): ${tail(ran.stdout + ran.stderr)}`,
    )
  }

  const listening = async (gone: () => boolean): Promise<string | undefined> => {
    for (const until = Date.now() + UP_MS; !gone() && Date.now() < until; await Bun.sleep(500)) {
      const pid = (await onVm("the forward's listener", LOOK)).stdout.trim()
      if (/^\d+$/u.test(pid)) return pid
    }
    return undefined
  }

  const up = async (): Promise<Serving | undefined> => {
    for (;;) {
      if (stopping) return undefined
      await free()
      if (starts === STARTS) {
        fail(
          `boat forward ${vm} exited after its ${STARTS}th start: the job's hosts cannot reach the hub at http://127.0.0.1:${port}; run the same command again to attach and forward again`,
        )
      }
      if (starts > 0) await Bun.sleep(AGAIN_MS)
      if (stopping) return undefined
      starts += 1
      const started = serve(
        `boat forward ${vm}`,
        ["boat", "forward", vm, "--reverse", "--local", local],
        { cwd: process.cwd(), env: boatEnv(), quiet: true },
      )
      current = started
      let gone = false
      void started.exited.then(() => {
        gone = true
      })
      const pid = await listening(() => gone)
      if (pid !== undefined && !gone) {
        await onVm("the forward's record", RECORD, pid)
        say(
          `${vm}: 127.0.0.1:${port} forwarded from here (start ${starts}), its listener pid ${pid}`,
        )
        return started
      }
      await started.stop()
    }
  }

  const first = await up()
  const watch = async (): Promise<never> => {
    for (let forward = first; forward !== undefined; forward = await up()) {
      const code = await forward.exited
      if (stopping) break
      say(`${vm}: boat forward exited ${code}; freeing its listener, then starting it again in 5 s`)
    }
    return never()
  }
  const failed = watch()
  failed.catch(() => {})
  return {
    failed,
    async stop() {
      stopping = true
      await current?.stop()
    },
  }
}
