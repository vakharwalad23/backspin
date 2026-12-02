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
| `packages/core` | runtime-agnostic engine: chunking, manifests, checkpoint, restore, GC, retention, storage interfaces; Node (`src/node`) and Durable Object (`src/cloudflare`) storage adapters |
| `packages/engine` | the machine engine (boot, restore, checkpoint, exec, jobs, diff, terminal, ticks), the service layer and REST router, the project store; runtime-neutral behind `MachineHost`, `Directory` and `RouterHost` |
| `packages/worker` | the Cloudflare adapters: Worker entry, Machine and Project Durable Objects over the engine, R2, `cloudflare:sockets` network, MCP endpoint, admin sweep, `scripts/e2e.ts` |
| `packages/node` | the Node host: HTTP and WebSocket server over the engine router, one worker thread per machine (`src/thread.ts`), files and node:sqlite for state |
| `packages/cli` | `backspin` CLI (Node 24, no dependencies; `src/cli.ts` commands, `src/bin.ts` entry) |
| `packages/web` | web UI (plain TypeScript + xterm, bundled by esbuild into `dist/`, served as Worker assets) |
| `examples/` | runnable use-case scripts over the REST API and MCP (`client.ts` holds the shared calls); typechecked as `@backspin/examples` |
| `patches/` | the pnpm patch to the published unkernel SDK (docs/tech-stack.md lists each change) |
| `images/` | `upload-alpine.sh`: puts the pinned Alpine image into R2 |

## Commands

```sh
pnpm install
pnpm typecheck                      # tsc in every package
pnpm test                           # vitest: core on Node and in workerd, worker unit tests
images/upload-alpine.sh --local     # once, for wrangler dev's local R2
pnpm --filter @backspin/worker dev  # builds the web UI, then wrangler dev on :8787
pnpm --filter @backspin/worker deploy   # backspin-dev (needs images/upload-alpine.sh --remote once)
BACKSPIN_URL=... BACKSPIN_KEY=... node packages/worker/scripts/e2e.ts [test...]   # end-to-end checks and measurements
pnpm --filter backspin build && node packages/cli/dist/bin.js --help   # the CLI
ADMIN_TOKEN_SHA256=... pnpm --filter @backspin/node start   # self-hosted on Node, :9090 (README, Self-hosting)
BACKSPIN_URL=... BACKSPIN_KEY=... node packages/web/scripts/smoke.ts   # web UI in headless Chrome (CHROME=path)
```

CI (`.github/workflows/`): `ci.yml` runs `pnpm typecheck` and `pnpm test` on
pushes and pull requests to dev and main; `e2e.yml` runs the end-to-end
script against backspin-dev weekly or on demand (repository variable
`BACKSPIN_URL`, secret `BACKSPIN_KEY` from a dedicated project).

Local secrets go in `packages/worker/.dev.vars` (`ADMIN_TOKEN_SHA256=<sha256
hex of the admin token>`), never in git; the deployment's come from
`wrangler secret put ADMIN_TOKEN_SHA256`. The admin token itself is stored
nowhere on the Cloudflare side.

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
