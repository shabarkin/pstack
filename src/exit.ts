const cleanups = new Set<() => void>()
const ends = new Set<(graceMs: number) => Promise<void>>()
let hooked = false

function cleanUp(): void {
  for (const cleanup of [...cleanups].reverse()) {
    cleanups.delete(cleanup)
    try {
      cleanup()
    } catch (error) {
      console.error(`an exit cleanup failed: ${error instanceof Error ? error.message : error}`)
    }
  }
}

const onSignal = (
  [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const
).map(([signal, code]) => ({
  signal,
  exit: () => {
    cleanUp()
    process.exit(code)
  },
}))

function hook(): void {
  if (hooked === cleanups.size > 0) return
  hooked = !hooked
  for (const { signal, exit } of onSignal) {
    if (hooked) process.on(signal, exit)
    else process.off(signal, exit)
  }
  if (hooked) process.on("exit", cleanUp)
  else process.off("exit", cleanUp)
}

export function retainExitCleanup(cleanup: () => void): () => void {
  cleanups.add(cleanup)
  hook()
  return () => {
    cleanups.delete(cleanup)
    hook()
  }
}

export function retainCommand(
  end: (graceMs: number) => Promise<void>,
  kill: () => void,
): () => void {
  ends.add(end)
  const forget = retainExitCleanup(kill)
  return () => {
    ends.delete(end)
    forget()
  }
}

export async function runExitCleanupsNow(graceMs = 60_000): Promise<void> {
  await Promise.all([...ends].map((end) => end(graceMs)))
  cleanUp()
}
