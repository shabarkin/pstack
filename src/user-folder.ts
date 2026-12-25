import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function userFolder(): string {
  const folder = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pstack")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return folder
}
