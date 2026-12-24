# Cutroom

Cutroom is a local video studio. Projects are ordinary HyperFrames folders. Keep project data on disk, preserve source media, and use the same editing and history operations from the UI and MCP.

## Tests

CI runs every suite on each pull request. While you work, run only the tests that cover your change:

```sh
bun run check
bun test tests/<name>.test.ts
bun run build && bunx playwright test e2e/<name>.spec.ts
```

- Leave the full `bun test`, `bun run test:e2e` and `bun run test:perf` to CI. The browser suites alone take over two hours on one computer.
- Run one Playwright command at a time on a computer, even across checkouts. They share a port, and a busy computer fails the timing tests.
- Merge main into a pull request only to fix a conflict, or when main changed the same files. CI already tests the pull request merged with main, and every push runs all the suites again.
- Delete worktrees, recordings and test output when you finish with them.
