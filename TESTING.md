# Testing

Run the TypeScript verification before opening the PR:

```bash
bun run typecheck
```

An additional syntax highlighting smoke check is available:

```bash
bun run scripts/highlight-smoke.ts
```

At the time this PR was prepared, the smoke check failed during TreeSitter initialization because `@opentui/core` could not resolve `web-tree-sitter/tree-sitter.wasm` from `node_modules/@opentui/core/parser.worker.js`. The fallback `highlight.js` portions of that smoke check completed successfully.
