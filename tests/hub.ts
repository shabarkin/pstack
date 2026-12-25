import { spawn } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"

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

const text = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined

interface Settings {
  readonly port?: number | undefined
  readonly "api-keys"?: readonly string[] | null | undefined
}

interface Written extends Settings {
  readonly "config-version"?: number
  readonly server?: Settings
  readonly access?: Settings
}

const served = (config: string): Settings => {
  const written = (parse(readFileSync(config, "utf8")) ?? {}) as Written
  return written.access !== undefined || (written["config-version"] ?? 0) >= 8
    ? { port: written.server?.port, "api-keys": written.access?.["api-keys"] }
    : written
}

// why: given a hub's config, it serves that config's port and keys as CLIProxyAPI does, until killed.
if (import.meta.main) {
  const [folder = "", config] = process.argv.slice(2)
  const at = (name: string) => join(folder, `hub ${name}`)
  const keys = (): readonly string[] => {
    if (config !== undefined) return served(config)["api-keys"] ?? []
    const key = text(at("key"))
    return key === undefined ? [] : [key]
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: config === undefined ? 0 : (served(config).port ?? 8317),
    idleTimeout: 0,
    fetch: (request) => {
      if (existsSync(at("stalls"))) return new Promise<Response>(() => {})
      const given = request.headers.get("authorization")
      appendFileSync(at("seen"), `${given ?? "-"}\n`)
      const redirects = text(at("redirects"))
      if (redirects !== undefined) return Response.redirect(redirects, 302)
      if (existsSync(at("stalls its body"))) {
        const body = new ReadableStream({
          start: (sent) => sent.enqueue(new TextEncoder().encode('{"data":[')),
        })
        return new Response(body, { headers: { "content-type": "application/json" } })
      }
      const answers = text(at("answers"))
      if (answers === undefined && keys().some((key) => given === `Bearer ${key}`)) {
        const ids = JSON.parse(text(at("models")) ?? "[]") as readonly string[]
        return Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) })
      }
      return new Response('{"error":"missing key"}', {
        status: answers === undefined ? 401 : Number(answers),
      })
    },
  })
  if (config === undefined) {
    process.stdin.on("end", () => process.exit(0))
    process.stdin.resume()
    process.stdout.write(`${server.port}\n`)
  } else {
    appendFileSync(at("pids"), `${process.pid}\n`)
  }
}
