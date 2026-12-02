# Tech stack

Versions as pinned in the lockfile on 2026-12-01.

| Dependency | Version | Why | What breaks if it changes |
| --- | --- | --- | --- |
| TypeScript | 7.0.2 | strict typing across all packages | typecheck only; no emitted runtime code depends on it |
| pnpm | 10.33.0 | workspaces, `patchedDependencies` for the unkernel patch | install, the SDK patch |
| Node | >= 24 | CLI runtime; `node:sqlite` for the self-hosted core adapter | Node adapter and CLI |
| vitest | 5.1.2 | one runner for Node and workerd tests | all tests |
| @cloudflare/vitest-plugin | 1.10.2 | runs the same core suite inside a Durable Object (successor of vitest-pool-workers) | the workers test project |
| @cloudflare/workers-types | 5.20261129.1 | types for the workers test harness | typecheck |
| fast-check | 4.11.0 | property tests for retention and GC | those tests |
| unkernel | 0.3.0-261130-3ef745b + patch | Linux kernel in wasm and its JS SDK | everything in the Machine DO; see the patch below. A new kernel build changes the snapshot fingerprint: old checkpoints then cold-boot on their disk instead of resuming |
| Alpine erofs | 3.24.4 (`alpine-3.24.4-1126495fedd7c694`) | the guest root image of that unkernel release, 4 MB, pinned by SHA-256 | boot; restores need the same image identity |
| wrangler | 4.170.0 | dev server, deploy, local R2 | dev and deploy |
| workerd compatibility date | 2026-11-23, `nodejs_compat` | JSPI and the APIs the SDK uses | the kernel may not load on older dates |
| Workers Rate Limiting binding | `ratelimits` in wrangler.jsonc | per-key and per-address limits without storage | requests over the limit get 429 |
| agents | 0.34.1 | `createMcpHandler`: stateless MCP over Streamable HTTP, no Durable Object (`McpAgent` is deprecated) | `/mcp` |
| @modelcontextprotocol/server | 2.4.0 (exact peer of agents) | MCP server and tool registration | `/mcp` |
| zod | 4.x | MCP tool input schemas (Standard Schema) | `/mcp` |
| @xterm/xterm, @xterm/addon-fit | 6.0.0, 0.11.0 | browser terminal | web UI terminal |
| esbuild | 0.28.x | bundles the two web pages, no framework; bundles the Node host's server and thread | web and Node host builds |
| ws | 8.x | WebSocket server for terminals on the Node host (Node has a client but no server) | Node host terminals |
| puppeteer-core | 24.x (dev) | drives a locally installed Chrome for the UI smoke script; no bundled browser | `packages/web/scripts/smoke.ts` only |

## The unkernel patch

`patches/unkernel@0.3.0-261130-3ef745b.patch` (pnpm `patchedDependencies`)
changes the published SDK minimally so it runs in workerd and inside a
128 MB isolate. Each item is a candidate to upstream; the workerd fixes
follow ivarvong/unkernel's fork (MIT), re-done against the npm build.

1. `exports["./core"]`: the shared core chunk, so a Worker can call
   `createKernelOn()` with its own platform instead of the web entry
   (which resolves `import.meta.url` assets at load time).
2. No short `Atomics.waitAsync` idle wait in workerd: it settles outside
   the request's I/O context and the guest stays parked.
3. Guest monotonic clock steps 0.05 ms per read in workerd, where
   `performance.now()` moves only at I/O; without it guest timers never
   expire while the guest computes. Its lead over the host clock is capped
   at 50 ms (above the kernel's 20 ms yield threshold): uncapped, a busy
   guest built a lead that then stretched every `sleep` (a 1 s loop ran at
   half speed).
4. Yield to the event loop through `setTimeout` in workerd (every 4th
   waits 1 ms so the loop polls I/O); `setImmediate` starves timers and
   storage confirmations.
5. `snapshot({ commit, liveMemory: true })`: `commit` gets the live
   memory (the kernel is held) and the free-page bitmap instead of a full
   copy, so checkpointing a 64 MiB guest needs no extra 64 MiB.
6. `restore: { memoryBytes, fillMemory }`: the restoring kernel fills its
   memory from chunks directly instead of from a full-size buffer.
7. Bounds on guest-supplied lengths and counts in the host code (after
   ivarvong/unkernel's hardening): kwblk requests at most 16 MiB and 4096
   segments that add up to the request inside guest memory; one Ethernet
   frame per network send, at most 4096 queued received frames, a sane IPv4
   total length and a clamped TCP MSS; vsock packets at most 68 KiB inside
   guest memory; at most 1024 iovecs, 4096 poll subscriptions and 4096-byte
   paths in WASI. Without them a guest could make the host copy or allocate
   gigabytes.
