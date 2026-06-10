# PR Notes

## Summary

- Adds provider picker detail panels with readiness, fallback, auth, and next-action information.
- Records provider probe metadata so missing CLIs, missing API credentials, and fallback model discovery are visible in the UI.
- Makes local command probing work across Windows and Unix shells and reports spawn failures instead of throwing.

## Verification

- Passed: `bun run typecheck`
- Failed: `bun run scripts/highlight-smoke.ts`
  - Fallback `highlight.js` checks passed.
  - TreeSitter checks failed because `@opentui/core` could not resolve `web-tree-sitter/tree-sitter.wasm` from `node_modules/@opentui/core/parser.worker.js`.

## Notes

- README was updated to mention the provider picker diagnostics.
- `bun.lock` is marked modified in the worktree, but `git diff` shows no content changes for it.
