# Modular code

- One package per boundary: `core` is runtime-agnostic and imports no
  Cloudflare, Node or browser API; adapters live in `worker` (Cloudflare)
  and `core/node` test adapters (Node).
- Storage and chunk stores sit behind the interfaces in
  `packages/core/src/storage.ts`; new backends implement them, callers
  never reach past them.
- Public APIs (package exports, REST routes, MCP tool schemas, CLI flags)
  change only to add or upgrade, never casually; a breaking change needs a
  `!` commit and a doc update.
- A module does one thing; no barrel files that re-export everything.
- No cross-package relative imports; import by package name.
