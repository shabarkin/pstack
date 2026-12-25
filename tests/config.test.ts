import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadConfig } from "../src/config"

const GATE_COMMAND = `command: ({ main, tip, affected, own, shard, times }) => [
      "make", "gate", "BASE=" + main, "REV=" + tip,
      ...affected.map((file) => "AFFECTED=" + file),
      ...own.map((file) => "OWN=" + file),
      ...(shard === undefined ? [] : ["SHARD=" + shard]),
      ...(times === undefined ? [] : ["TIMES=" + times]),
    ],`

const ADAPTER = `export default {
  gate: {
    ${GATE_COMMAND}
    shards: 4,
    tests: (path) => path.startsWith("tests/") && path.endsWith(".test.sh"),
    times: "gate/times.json",
    covers: (test, path) => path === test,
  },
  affected: {
    list: ({ main, tip }) => ["./tools/affected", main, tip],
    run: ({ main, shard }) => ["./tools/affected", main, "--run", ...(shard === undefined ? [] : [shard])],
  },
  lanes: [{ name: "browser", command: ["make", "browser"], paths: /^web\\//u }],
  checks: [
    { commands: ["make lint"] },
    { commands: ["make native"], paths: /^native\\//u },
  ],
  docs: { paths: /\\.md$/u, except: /^web\\//u, checked: ({ tip, paths }) => ["./tools/published", tip, ...paths] },
  small: { aside: /^tests\\//u, areas: /^libs\\/[^/]+\\//u },
  risks: [
    { name: "the wire format", paths: /^wire\\//u },
    { name: "a listed path", paths: ({ main }) => new RegExp("^listed-at-" + main + "/", "u") },
  ],
  leakCheck: ({ revisions }) => ["./tools/leaks", ...revisions],
  knownFailures: "FAILURES.md",
  card: { runner: "local", checks: ["make lint"], rules: "", guides: "" },
  runners: {
    boat: {
      snapshot: "a-snapshot",
      environment: "jobs",
      checkout: "service",
      prelude: "make deps",
      results: "JOB_OUT",
      clean: "make clean",
      warm: ["deps.lock"],
      setup: { script: "tools/setup.sh", prepare: ({ out, main }) => ["./tools/prepare", out, main] },
    },
  },
}
`

let scratch: string

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "pstack config "))
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

function repository(name: string, adapter?: string): string {
  const root = join(scratch, name)
  mkdirSync(root, { recursive: true })
  if (adapter !== undefined) writeFileSync(join(root, "pstack.config.ts"), adapter)
  return root
}

test("a repository's pstack.config.ts loads, and its commands build each call's arguments from the facts pstack gives them", () => {
  const config = loadConfig(repository("valid", ADAPTER))
  expect(
    config.gate.command({
      main: "m1",
      tip: "t1",
      affected: ["tests/a.test.sh", "tests/b.test.sh"],
      own: ["tests/b.test.sh"],
      shard: "2/4",
      times: "in/times.json",
    }),
  ).toEqual([
    ...["make", "gate", "BASE=m1", "REV=t1", "AFFECTED=tests/a.test.sh"],
    ...["AFFECTED=tests/b.test.sh", "OWN=tests/b.test.sh", "SHARD=2/4", "TIMES=in/times.json"],
  ])
  const listed = config.risks.find(({ name }) => name === "a listed path")?.paths
  expect(
    typeof listed === "function" && listed({ root: "/r", main: "m1" }).test("listed-at-m1/a"),
  ).toBe(true)
  expect(config.gate.tests("tests/a.test.sh")).toBe(true)
  expect(config.gate.tests("web/a.test.sh")).toBe(false)
  expect(config.leakCheck({ revisions: ["t1", "--not", "m1"] })).toEqual([
    "./tools/leaks",
    "t1",
    "--not",
    "m1",
  ])
  expect(config.runners.boat?.snapshot).toBe("a-snapshot")
  expect(config.runners.boat?.setup?.prepare({ out: "o1", main: "m1" })).toEqual([
    "./tools/prepare",
    "o1",
    "m1",
  ])
})

test("a missing or invalid config fails to load and names its file or the failing key, runners.boat.hub among them, since the VMs' sign-in is pstack's", () => {
  expect(() => loadConfig(repository("none"))).toThrow(/^no pstack\.config\.ts at /u)
  const noGate = repository("no gate", ADAPTER.replace(GATE_COMMAND, ""))
  expect(() => loadConfig(noGate)).toThrow(/gate\.command/u)
  const textPaths = repository("text paths", ADAPTER.replace("paths: /^web\\//u", 'paths: "web/"'))
  expect(() => loadConfig(textPaths)).toThrow(/lanes\.0\.paths/u)
  const badSnapshot = repository("bad snapshot", ADAPTER.replace('"a-snapshot"', '"A snapshot"'))
  expect(() => loadConfig(badSnapshot)).toThrow(/runners\.boat\.snapshot/u)
  const jobCheckout = repository(
    "job checkout",
    ADAPTER.replace('checkout: "service"', 'checkout: "job"'),
  )
  expect(() => loadConfig(jobCheckout)).toThrow(/runners\.boat\.checkout/u)
  const ownHub = repository(
    "own hub",
    ADAPTER.replace(
      'warm: ["deps.lock"],',
      'warm: ["deps.lock"],\n      hub: { url: ["./tools/hub"], join: () => ["./tools/hub"], probe: "/health", answers: 204 },',
    ),
  )
  expect(() => loadConfig(ownHub)).toThrow(/runners\.boat: Unrecognized key: "hub"/u)
  const badBuild = repository(
    "bad build",
    ADAPTER.replace('["./tools/leaks", ...revisions]', "revisions.length"),
  )
  const built = loadConfig(badBuild)
  expect(() => built.leakCheck({ revisions: ["t1"] })).toThrow()
})
