export default {
  gate: {
    command: () => ["make", "test"],
    shards: 1,
    tests: (path: string) => /(?:^|\/)tests?\/|\.test\./u.test(path),
    times: "pstack/times.json",
    covers: (test: string, path: string) => test === path,
  },
  affected: { list: () => ["true"], run: () => ["true"] },
  lanes: [],
  checks: [],
  docs: { paths: /\.md$/u, except: /^$/u, checked: () => ["false"] },
  small: { aside: /^(?:tests?|docs)\//u, areas: /^[^/]+\//u },
  risks: [],
  leakCheck: () => ["true"],
  knownFailures: ".dev/README.md",
  card: { runner: "local", checks: [], rules: "", guides: "" },
  runners: {},
}
