const TESTS =
  'bun install --frozen-lockfile && exec bun test --reporter=junit --reporter-outfile="$PSTACK_OUT/gate.junit.xml"'

const only = (files: readonly string[]) => ["sh", "-c", `${TESTS} "$@"`, "tests", ...files]

export default {
  gate: {
    command: () => only([]),
    only: ({ files }: { files: readonly string[] }) => only(files),
    shards: 1,
    tests: (path: string) => /^tests\/[^/]+\.test\.ts$/u.test(path),
    times: "pstack/times.json",
    covers: (test: string, path: string) =>
      test === path || path === test.replace(/^tests\/(.+)\.test\.ts$/u, "src/$1.ts"),
  },
  affected: { list: () => ["true"], run: () => only([]) },
  lanes: [],
  checks: [{ commands: ["bun install --frozen-lockfile", "bun run typecheck"] }],
  docs: { paths: /\.md$/u, except: /^(?:skills|templates)\//u, checked: () => ["false"] },
  small: { aside: /^tests\//u, areas: /^[^/]+\//u },
  risks: [
    { name: "secrets and sign-in", paths: /^src\/(?:secrets?|sign-in|codex-login|mask)\.ts$/u },
    { name: "the merge lock and the push", paths: /^src\/(?:lock|file-lock|push)\.ts$/u },
  ],
  leakCheck: ({ revisions }: { revisions: readonly string[] }) => [
    ...["gitleaks", "git", "--no-banner", "--redact", `--log-opts=${revisions.join(" ")}`, "."],
  ],
  knownFailures: ".dev/README.md",
  card: { runner: "local", checks: ["bun run typecheck"], rules: "", guides: "README.md, LEDGER.md" },
  runners: {},
}
