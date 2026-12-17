import { appendFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

const state = process.env.RUNNER_STATE ?? ""
const [what = "", ...args] = process.argv.slice(2)
appendFileSync(join(state, "calls"), `${[what, ...args].join(" ")}\n`)
if (what !== "job") process.exit(what === "delete" ? 0 : 2)

const [name = "", commit = "", ...rest] = args
const options = rest.slice(0, rest.indexOf("--"))
const command = rest.slice(rest.indexOf("--") + 1)
const valuesOf = (flag: string) => options.filter((_, at) => options[at - 1] === flag)
const job = join(state, name)
const root = process.cwd()
const run = (argv: readonly string[], cwd: string) =>
  Bun.spawnSync([...argv], {
    cwd,
    env: { ...process.env, OUT: join(job, "out") },
    stdout: "pipe",
    stderr: "pipe",
  })

rmSync(job, { recursive: true, force: true })
for (const folder of ["in", "out"]) mkdirSync(join(job, folder), { recursive: true })
run(["git", "clone", "--quiet", root, join(job, "checkout")], root)
run(["git", "checkout", "--quiet", commit], join(job, "checkout"))
for (const file of valuesOf("--file")) cpSync(file, join(job, "in", basename(file)))
const ran = run(command, join(job, "checkout"))
const output = `${ran.stdout}${ran.stderr}`
const common = run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], root)
const logs = join(common.stdout.toString().trim(), "pstack", "logs", "vm")
mkdirSync(logs, { recursive: true })
writeFileSync(join(logs, `${name}.log`), output)
process.stdout.write(output)
for (const out of valuesOf("--out")) cpSync(join(job, "out"), out, { recursive: true })
process.exit(ran.exitCode ?? 1)
