# Observability

## Logs

Every component logs structured JSON, one object per line, through
`createLogger` (`packages/core/src/log.ts`). Workers Logs collects them
(`observability.enabled` in `wrangler.jsonc`; 7 days on Paid). Locally,
`wrangler dev` prints them.

Fields on every line:

| Field | Meaning |
| --- | --- |
| `ts` | ISO time (in workerd it moves only at I/O, so it groups by I/O step) |
| `level` | `debug`, `info`, `warn`, `error` |
| `event` | what happened, `area.action` |
| `trace` | request trace id; `alarm-<base36>` for alarm ticks |
| `project`, `machine`, `checkpoint` | when known |

Never logged: API keys, share secrets (only the first 6 chars of a share
id), command lines, stdin/stdout, terminal bytes, file contents.

On the Node host the same JSON lines go to the server's stdout (machine
threads share it); `server.listening`, `server.resume_failed`,
`request.crash`, `thread.crashed` (an uncaught error ended a machine
thread; its calls fail like a reset and the next call starts a new one)
and `thread.message_failed` are its own.

## Trace ids

The Worker takes `x-trace-id` from the request (or makes one), returns it
in the `x-trace-id` response header and in every error body, and passes it
as the first argument of every Durable Object RPC (and as `x-trace-id` on
WebSocket upgrades). Core functions log through the logger the DO built
with that trace. So one id follows a request Worker -> Project DO ->
Machine DO -> core; search Workers Logs for `trace:<id>`.

## Events

| Event | Where | Notes |
| --- | --- | --- |
| `project.create`, `key.create`, `key.rotate`, `key.revoke` | Worker, Project DO | key id only, never the secret |
| `auth.failed` | Worker | path only |
| `request.error` | Worker | method, path, status, error, ms |
| `request.retry_after_reset` | Worker | a read (info, wake, timeline, job) hit a reset object and was retried once on a fresh stub |
| `machine.create` | Machine | kind, `from` checkpoint for branches/forks |
| `machine.boot`, `machine.restore`, `machine.ready` | Machine | `bootMs` (in-object timing, see below) |
| `machine.restore_failed` | Machine | snapshot could not resume (other kernel build); cold boots the same disk |
| `machine.exec` | Machine | exit code, pre-exec checkpoint |
| `checkpoint.create` | Machine | reason, `bytesNew`, `chunksNew`, `bytesTotal` |
| `checkpoint.export` | Machine | chunks named, packs written to R2, pinned |
| `checkpoint.failed`, `checkpoint.sync_failed` | Machine | snapshot retried 5 times first |
| `machine.rewind`, `machine.restart` | Machine | |
| `machine.branch`, `share.create`, `share.revoke` | Worker | |
| `machine.hydrated` | Machine | branch or fork no longer needs R2 |
| `job.start`, `job.done`, `job.poll_failed` | Machine | `exitCode` null on `job.done`: the process vanished without an exit code (lost) |
| `machine.resume` | Machine | alarm found no kernel (after eviction, deploy, abort) |
| `machine.sleep` | Machine | idle checkpoint taken, writes synced, object aborted |
| `tick.failed` | Machine | a periodic checkpoint, hydration step or GC failed; the next tick retries |
| `machine.expired`, `machine.delete` | Machine | forks at TTL; deletes |
| `machine.ttl` | Machine | fork or helper expiry time |
| `terminal.open` | Machine | |
| `machine.http` | Machine | a request through the port proxy: port, method, status (no path) |
| `diff.done`, `diff.script` | helper Machine | `diff.script` when the helper's shell failed or found nothing |
| `disk.error` | Machine | a block request failed (machines in worker threads; the SDK reports it) |
| `object.start` | Machine (Worker) | an object instance started: `object` (DO id prefix) and `isolate` (random per isolate); the same object in a new isolate seconds after `machine.create` is a platform reset |
| `disk.failed` | Machine | the data disk failed an operation and the guest got EIO; the object resets and the next call resumes from the latest checkpoint |
| `net.error` | Machine | a guest TCP connection could not open (port only, no host) |
| `machine.exited` | Machine | the kernel ended (kernel panic, wasm trap) |
| `gc.run`, `gc.shared` | Machine, cron | manifests and chunks deleted |
| `gc.shared_skipped` | cron | a share or transfer record failed validation; nothing was swept this run |
| `checkpoint.unpin` | Machine | a share, branch or diff released its pin (`ref` kind only) |
| `admin.sweep_objects` | Worker | objects inspected, orphans found and wiped (`dryRun` reports only) |

## Where to look

- **A request failed**: the response's `trace`; search it in Workers Logs
  (dashboard, Workers > backspin-dev > Logs) or `wrangler tail backspin-dev
  --format json`.
- **A machine misbehaves**: filter by `machine`; the sequence of
  `machine.*` and `checkpoint.*` events tells boots, restores and sleeps.
- **Timing**: inside a Durable Object `Date.now()` and `performance.now()`
  advance only at I/O, so in-object durations (`bootMs`, `ms` of exec)
  undercount CPU-bound work. Measure from the client (`scripts/e2e.ts`
  does) for real latencies.

## Common failure signatures

| Signature | Meaning | What to do |
| --- | --- | --- |
| `request.error` 503 `checkpoint failed: snapshot: ... in flight` | the guest had I/O in flight five times in a row | retry; long-running `exec` calls hold vsock, prefer jobs |
| `machine.restore_failed` with `saved by another kernel build` | unkernel was upgraded; old snapshots cannot resume | the machine cold-boots on the checkpoint's disk: files survive, processes do not |
| `Durable Object reset because its code was updated` / `exceeded memory` | a deploy or a platform update (it also happens with no deploy of ours), or two kernels in one 128 MB isolate | reads retry once by themselves (`request.retry_after_reset`); writes (exec, checkpoint, rewind) return 503 `the machine was reset during this call`, and the next call or tick resumes from the latest checkpoint. Frequent `exceeded memory` means machines are landing together: lower `memoryMiB` |
| `disk.failed` and exec 503 `the machine's disk failed` | a reset object's storage rejected the guest's disk I/O, or a shared-tier read failed | nothing to repair: the object resets, the guest never checkpoints the failed state, and the next call resumes from the latest checkpoint; repeated on one branch means its packs are missing from the shared tier |
| a deleted machine or expired fork logs `machine.resume` again | its deletion was not durable before the object reset | every abort now waits for `storage.sync()`; list the namespace's object ids with the Cloudflare API and `POST /v1/admin/sweep-objects` them |
| `pack ... is missing from the shared tier` / `chunk ... is missing from pack` | a branch read a chunk after its pack was swept | should not happen while its `transfers/` record exists; check `gc.shared` timing |
| `distro image ... is missing from R2` | image not uploaded | `images/upload-alpine.sh --remote` |
| 429 `rate limited` | a key over 600 requests a minute, or one address over 20 share forks a minute | back off; raise the limits in `wrangler.jsonc` (`ratelimits`) |
| exec hangs then times out | guest waiting on input or deadlocked | `GET /jobs`, or rewind |
