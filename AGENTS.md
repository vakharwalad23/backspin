# AGENTS.md

backspin runs real Linux machines (unkernel: Linux compiled to
WebAssembly) inside Cloudflare Durable Objects and keeps a continuous,
deduplicated history of each one, so a user or an agent can rewind a
machine, branch a new one from any moment, diff two moments, and share a
frozen moment as a read-only fork.

Start with [README.md](README.md) for usage, then `docs/`:

- [docs/architecture.md](docs/architecture.md): components and flows.
- [docs/tech-stack.md](docs/tech-stack.md): dependencies, versions, why.
- [docs/connections.md](docs/connections.md): data between the pieces.
- [docs/observability.md](docs/observability.md): logs, trace ids,
  failure signatures.

## Layout

| Path | What |
| --- | --- |
| `packages/core` | runtime-agnostic engine: chunking, manifests, checkpoint, restore, GC, retention, storage interfaces |

## Commands

```sh
pnpm install
pnpm typecheck        # tsc in every package
pnpm test             # vitest in every package
```

## Rules

Read and follow every file in `.claude/rules/`; they override habits.

| Rule | Summary |
| --- | --- |
| [comments.md](.claude/rules/comments.md) | comment only decisions and trade-offs, one line, never restate code |
| [commits.md](.claude/rules/commits.md) | conventional commits with a why, small and green, no trailers, branch flow |
| [modular-code.md](.claude/rules/modular-code.md) | package boundaries, adapters behind interfaces, stable public APIs |
| [clean-code.md](.claude/rules/clean-code.md) | no dead code, debug logs, placeholders or reasonless TODOs |
| [type-safety.md](.claude/rules/type-safety.md) | strict TS, no `any`, exhaustive switches, op queue, gates, idempotent alarms |
| [docs.md](.claude/rules/docs.md) | only README, AGENTS, CLAUDE and four docs; update with the change |
| [logging.md](.claude/rules/logging.md) | structured JSON with trace ids, audit every state change, no secrets |
