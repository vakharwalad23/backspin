# Modular code

- One package per boundary: `core` is runtime-agnostic and imports no
  Cloudflare, Node or browser API, except its thin storage adapters in
  `core/src/node` (node:sqlite, filesystem) and `core/src/cloudflare`
  (structural, no runtime import). `engine` holds the machine logic, the
  service and the router behind host interfaces (`MachineHost`,
  `Directory`, `RouterHost`); `worker` and `node` only adapt a runtime to
  them. Bindings and Durable Objects live in `worker`.
- Storage and chunk stores sit behind the interfaces in
  `packages/core/src/storage.ts`; new backends implement them, callers
  never reach past them.
- Public APIs (package exports, REST routes, MCP tool schemas, CLI flags)
  change only to add or upgrade, never casually; a breaking change needs a
  `!` commit and a doc update.
- A module does one thing; no barrel files that re-export everything.
- No cross-package relative imports; import by package name.
