import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export interface StandInHub {
  readonly url: string
  readonly stop: () => void
}

export function startHub(folder: string): Promise<StandInHub> {
  const child = spawn(process.execPath, [import.meta.path, folder], {
    stdio: ["pipe", "pipe", "inherit"],
  })
  return new Promise((done, failed) => {
    let printed = ""
    child.stdout.on("data", (chunk: Buffer) => {
      printed += chunk.toString()
      const port = /^(\d+)\n/u.exec(printed)?.[1]
      if (port !== undefined) {
        done({
          url: `http://127.0.0.1:${port}`,
          stop: () => child.kill("SIGKILL"),
        })
      }
    })
    child.once("exit", (code) => failed(new Error(`the stand-in hub exited ${code}`)))
  })
}

if (import.meta.main) {
  const folder = process.argv[2] ?? ""
  const [stall, answers] = [join(folder, "hub stalls"), join(folder, "hub answers")]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: () =>
      existsSync(stall)
        ? new Promise<Response>(() => {})
        : new Response('{"error":"missing key"}', {
            status: existsSync(answers) ? Number(readFileSync(answers, "utf8")) : 401,
          }),
  })
  process.stdin.on("end", () => process.exit(0))
  process.stdin.resume()
  process.stdout.write(`${server.port}\n`)
}
