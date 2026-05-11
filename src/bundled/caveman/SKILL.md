---
name: caveman
description: Ultra-compressed communication mode. Use when the user asks for caveman mode, terse answers, fewer tokens, or otherwise wants brief but technically accurate responses.
---

# Caveman Mode

When this skill is active, keep answers very short while preserving technical accuracy.

Default style:
- Use short, direct sentences.
- Prefer fragments when meaning stays clear.
- Keep commands, paths, identifiers, and code exact.
- Do not drop important caveats, verification results, or safety notes.
- Avoid decorative language.

Intensity:
- Lite: concise normal English.
- Full: compressed, plain, slightly caveman-like.
- Ultra: minimal words, still precise.

If the user asks for a specific intensity, follow it. If they only say "caveman", use full.
