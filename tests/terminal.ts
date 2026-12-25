export interface InTerminal {
  readonly exited: Promise<number>
  output(): string
  type(text: string): void
  shows(text: string, times?: number): Promise<void>
  next(command: readonly string[]): Promise<number>
  close(): void
}

export const count = (output: string, text: string): number => output.split(text).length - 1

export function inTerminal(
  command: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string> },
): InTerminal {
  const decoder = new TextDecoder()
  const checks = new Set<() => void>()
  let output = ""
  const terminal = new Bun.Terminal({
    data(_, data) {
      output += decoder.decode(data, { stream: true })
      for (const check of [...checks]) check()
    },
  })
  const spawn = (argv: readonly string[]) =>
    Bun.spawn([...argv], { cwd: options.cwd, env: options.env, terminal }).exited
  return {
    exited: spawn(command),
    output: () => output,
    type: (text) => void terminal.write(text),
    shows: (text, times = 1) =>
      new Promise((resolve, reject) => {
        const late = setTimeout(() => {
          checks.delete(check)
          reject(new Error(`the terminal never showed ${JSON.stringify(text)}:\n${output}`))
        }, 10_000)
        const check = () => {
          if (count(output, text) < times) return
          checks.delete(check)
          clearTimeout(late)
          resolve()
        }
        checks.add(check)
        check()
      }),
    next: spawn,
    close: () => terminal.close(),
  }
}
