# backspin

Time travel for running Linux machines on Cloudflare.

backspin boots real Linux machines ([unkernel](https://unkernel.dev):
Linux 7.3 compiled to WebAssembly, running unmodified aarch64 Alpine 3.24)
inside Cloudflare Durable Objects and records a continuous, deduplicated
history of each one. From any moment you can:

- **rewind** a running machine to a checkpoint or a timestamp: files and
  running processes come back,
- **branch** a new machine from any moment while the original keeps running,
- **diff** two moments (files added, removed, changed),
- **share** a frozen moment as a link that opens a private, expiring fork in
  the browser,
- run **long jobs** that survive Durable Object eviction and deploys.

Checkpoints happen on demand, before every agent `exec`, every 30 s while a
machine is active, after each shell prompt, before a job starts, and before
an idle machine goes to sleep. Only changed 16 KiB memory chunks and 64 KiB
disk chunks are stored.

## Quick start

```sh
pnpm install
images/upload-alpine.sh --local                # the Alpine image into wrangler dev's R2
TOKEN=$(openssl rand -hex 24); echo "admin token: $TOKEN"   # keep it; only its hash is stored
echo "ADMIN_TOKEN_SHA256=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)" > packages/worker/.dev.vars
pnpm --filter @backspin/worker dev             # http://localhost:8787

curl -X POST -H "authorization: Bearer $TOKEN" localhost:8787/v1/projects
# {"project":"p...","key":"bsk_p..._..."}   <- the API key, shown once
```

Open http://localhost:8787, paste the key, press New. Deploy with
`images/upload-alpine.sh --remote`, `wrangler secret put ADMIN_TOKEN_SHA256`
(the hash, as above) and
`pnpm --filter @backspin/worker deploy` (Workers Paid; the Worker is
`backspin-dev`).

## Self-hosting on Node

The same engine runs on a plain machine with Node 24 (`packages/node`): one
process serves the API, the web UI, terminals and MCP, and each awake
machine runs in its own worker thread (the JIT is on there, so guests run
about twice as fast as in workerd).

```sh
pnpm install && pnpm --filter @backspin/web build
TOKEN=$(openssl rand -hex 24); echo "admin token: $TOKEN"
ADMIN_TOKEN_SHA256=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1) \
  BACKSPIN_DATA=./data PORT=9090 pnpm --filter @backspin/node start
curl -X POST -H "authorization: Bearer $TOKEN" localhost:9090/v1/projects
```

State lives under `BACKSPIN_DATA`: one SQLite file per machine and per
project, the shared packs and share records as files, and the Alpine image
(downloaded once and checked against its hash). `BACKSPIN_GUEST_NET` is
`public` (the internet, but no private or loopback addresses; the default),
`all`, or `none`. Machines whose alarm was pending when the server stopped
resume when it starts again. Share-fork rate limits key on the TCP peer
address; behind a reverse proxy they see the proxy. At most
`BACKSPIN_MAX_FORKS` (16) share forks are awake at once; more get 503. Not yet on Node: the admin object sweep
(Cloudflare-only) and S3 as the shared tier (a `PackStore` over S3 is the
next adapter).

## API

Every call takes `Authorization: Bearer <key>`. Full routes and shapes are
in [docs/connections.md](docs/connections.md).

```sh
B=https://backspin-dev.<account>.workers.dev; K="authorization: Bearer $KEY"; J='content-type: application/json'
M=$(curl -s -X POST -H "$K" -H "$J" -d '{"name":"demo"}' $B/v1/machines | jq -r .id)
curl -s -X POST -H "$K" -H "$J" -d '{"cmd":"echo hi > /root/f"}' $B/v1/machines/$M/exec
CP=$(curl -s -X POST -H "$K" $B/v1/machines/$M/checkpoints | jq -r .id)
curl -s -X POST -H "$K" -H "$J" -d '{"cmd":"rm -rf /root"}' $B/v1/machines/$M/exec
curl -s -X POST -H "$K" -H "$J" -d "{\"checkpoint\":\"$CP\"}" $B/v1/machines/$M/rewind
curl -s -X POST -H "$K" -H "$J" -d '{"at":"2026-12-01T10:00:00Z"}' $B/v1/machines/$M/rewind
curl -s -X POST -H "$K" -H "$J" -d "{\"checkpoint\":\"$CP\"}" $B/v1/machines/$M/branch
curl -s -H "$K" "$B/v1/machines/$M/diff?from=$CP"
curl -s -X POST -H "$K" -H "$J" -d "{\"checkpoint\":\"$CP\"}" $B/v1/machines/$M/shares   # -> url
curl -s -X POST -H "$K" -H "$J" -d '{"cmd":"make -j1 all"}' $B/v1/machines/$M/jobs
```

The terminal is a WebSocket at `/v1/machines/:id/terminal` (key as the
second subprotocol: `["backspin", key]`).

A server in the guest is reachable through the API:
`/v1/machines/:id/ports/8080/some/path` proxies any request to the guest's
127.0.0.1:8080 (HTTP/1.1, the key required, never forwarded).

Keys: `POST /v1/keys {"label":"ci","machines":["m..."]}` issues a key that
reaches only those machines (it cannot create machines or manage keys);
`POST /v1/keys/:id/rotate` replaces a key's secret and `DELETE
/v1/keys/:id` revokes it. Each key may make 600 requests a minute.

## CLI

`packages/cli` (Node 24, no dependencies; `pnpm --filter backspin build`,
then `node packages/cli/dist/bin.js` or `npm link`). It is ready to publish
as `backspin` on npm (the name is free as of 2026-12-02): `cd packages/cli
&& npm publish` typechecks, tests and builds first, and ships only `dist/`
and the LICENSE.

```sh
backspin login https://backspin-dev.<account>.workers.dev bsk_...
backspin create --name demo
backspin exec m123 'apk info | wc -l'
backspin ssh m123                       # Ctrl-] leaves
backspin checkpoint m123 -l "before upgrade"
backspin timeline m123
backspin rewind m123 c0abc... | backspin rewind m123 --at 2026-12-01T10:00:00Z
backspin branch m123 --name experiment
backspin diff m123 c0abc...             # + added, - removed, ~ changed
backspin share m123 --ttl 60
backspin keys create --label ci --machines m123   # a key for one machine
backspin port m123 8080 /index.html     # a server inside the guest
```

## MCP

`POST /mcp` speaks MCP over Streamable HTTP (stateless), with the same
bearer key. Tools: `machine_create`, `machine_list`, `exec`, `checkpoint`,
`timeline`, `rewind`, `branch`, `diff`. Every `exec` checkpoints first and
returns the checkpoint id, so an agent can undo its recent steps with
`rewind` (retention keeps the newest 50 checkpoints, one per hour for a day
and one per day for a month; label a checkpoint to keep it).

```json
{ "mcpServers": { "backspin": { "url": "https://backspin-dev.<account>.workers.dev/mcp",
  "headers": { "Authorization": "Bearer bsk_..." } } } }
```

## Examples

`examples/` holds runnable scripts, one use case each, with no
dependencies (Node 24 runs them as they are). They create their own
machines and delete them when done.

```sh
BACKSPIN_URL=http://localhost:9090 BACKSPIN_KEY=bsk_... node examples/agent-undo.ts
```

| Script | Shows |
| --- | --- |
| `agent-undo.ts` | an agent loop where every step runs behind a checkpoint; a step that fails the health check (deleting the project, killing its worker) is rewound, processes included |
| `mcp-agent.ts` | the same through the MCP tools over raw JSON-RPC: exec returns its checkpoint, diff explains a bad step, rewind takes it back |
| `fan-out.ts` | one prepared machine branched four ways; each branch installs its own compressor and runs in parallel; the results pick a winner |
| `bisect.ts` | a binary search over a machine's history with throwaway branches, ending at the step that broke the test and its diff |
| `what-changed.ts` | what a command (default: an `apk add` plus edits) added, changed and removed on disk, then a rewind that undoes it |
| `share-repro.ts` | a broken moment shared as a link; the recipient forks it, fixes it in their own shell, and the original stays as it was |
| `long-job.ts` | a 90 s job through a forced restart: it resumes from the latest checkpoint and finishes |
| `preview-server.ts` | a web server in the guest reached through the port proxy, then rewound to an earlier version of the site while running |

## Limits

- **Networking.** The guest's TCP goes out through the Durable
  Object (`cloudflare:sockets`) and names resolve over DNS-over-HTTPS, so
  `apk add`, `git clone` and `curl` work. Inbound only through the
  authenticated HTTP port proxy (no raw TCP, no TLS termination), no UDP
  beyond DNS, no ICMP, and `cloudflare:sockets` refuses private ranges and
  Cloudflare's own IPs (sites behind Cloudflare are unreachable over TCP).
  Open connections reset on rewind and restart.
- **Interpreter only.** workerd cannot compile wasm at run time, so
  unkernel's JIT is off: guest code runs about 2x slower than with it.
- **48 MiB guest memory** by default (36 MiB usable; 48-96 with
  `memoryMiB`). One 128 MB isolate can host several Durable Objects, so
  larger guests risk out-of-memory resets when two land together.
- **Eviction loses at most 40 s** of a job's or an active user's work
  (30 s checkpoint interval plus a 10 s tick), at most 130 s of background
  work nobody is watching (run long work as a job for the tight bound),
  and nothing at idle sleep. Quiet guests are not checkpointed until
  something happens, so memory-only changes made with little CPU (a network
  daemon's state, `/dev/shm`) can lose up to 5 minutes to an eviction.
- **Cloudflare resets objects at times of its choosing**, also with no
  deploy: on 2026-12-02 new branches doing heavy work in their first
  seconds were reset in most parallel runs (`object.start` shows them
  coming back in a new isolate). A call in flight then returns 503, the
  guest never checkpoints the broken moment, and the next call resumes
  from the latest checkpoint: make steps repeatable or retry them
  (`examples/client.ts`, `retryOnReset`).
- **Rewind restarts the object**: open terminals reconnect; TCP connections
  and `exec` calls in flight are reset (unkernel's restore semantics).
- **Diff compares file contents and existence**, not permissions or times.
- **A share link is a bearer secret**: anyone with it can open forks until
  it is revoked (`DELETE /v1/shares/:id`) or expires.
- **Not for hostile guests yet.** Guest-supplied lengths in the SDK's
  block, network, vsock and WASI host code are bounded (patch item 7) and
  the Worker holds only a hash of the admin token, but a guest still runs
  in an isolate that holds the Worker's bindings (R2, both Durable Object
  namespaces) and may share it with other machines. Isolation per tenant
  needs a Worker per tenant (Workers for Platforms, a paid add-on).

## Upgrading unkernel

A checkpoint resumes only on the kernel build that took it; each records
it (`kernel` in the timeline, with `resumable` for this Worker's build).
To upgrade:

1. Bump `unkernel` and regenerate the SDK patch (`pnpm patch`), then check
   the patch still applies and `pnpm test` passes.
2. Before deploying, let machines sleep (an idle checkpoint is taken) or
   checkpoint them, so their newest checkpoint holds everything on disk.
3. Deploy. A machine whose newest checkpoint is from the old build
   cold-boots that checkpoint's disk once (files and installed packages
   stay, running processes do not) and takes a fresh `boot` checkpoint;
   from then on it resumes normally. Older checkpoints stay usable for
   rewind, branch and diff, as disk-only moments.

## Measured (backspin-dev, 2026-12-02)

Client-side wall times from `packages/worker/scripts/e2e.ts`, run from
India against the deployed Worker (so each call includes the round trip,
~200 ms):

| Operation | Time |
| --- | --- |
| create a machine (image fetch, cold boot, boot checkpoint) | 2.1-4.6 s |
| warm `exec` (`true`), median of 5 | 216 ms |
| manual checkpoint (48 MiB guest, running) | 0.5-2.5 s |
| rewind in place (restore from chunks) | 0.7-1.0 s |
| restart, resume from the latest checkpoint | 0.6-1.2 s |
| branch (publish packs, new machine restores) | 8-10 s |
| open a share fork | 3.2-3.4 s |
| diff two moments (helper machine) | 5.8-6.5 s |
| `apk add jq` over the guest network | 3.4-5.0 s |
| long job, forced restart mid-run | 15-16 s of guest work lost (bound: 40 s) |

Bytes written per checkpoint (memory in 16 KiB chunks plus disk chunks
flushed since the last one), steady state:

| Workload between checkpoints | Written | Checkpoint size | Dedupe ratio |
| --- | --- | --- | --- |
| idle, 5 s | 1.3 MB (81 chunks) | 19.4 MB | 14.8x |
| one small `exec` | 4.7 MB | 19.6 MB | 4.1x |
| 8 MB random write + `find /` | 25.7 MB | 62.9 MB | 2.4x |

## Cost note

Computed from the `cost` scenario (one machine, an `exec` every 10 s for
305 s: 8 checkpoints, 3,614 SQLite rows plus 30 alarm rows, 62 MB
written) and Workers Paid list prices of 2026-12-01: duration $12.50 per
million GB-s (400,000 included per month), rows written $1.00 per million
(50 million included), SQLite storage $0.20 per GB-month (5 GB included),
requests $0.15 per million (1 million included).

A **typical day** for one machine: two one-hour sessions of light use, each
followed by the 5 minute idle tail before it sleeps (130 min awake), asleep
the rest of the day.

| Item | Per day | Per month | At list price |
| --- | --- | --- | --- |
| Duration: 7,800 s awake x 128 MB | 975 GB-s | 29,250 GB-s | $0.37 |
| Rows written: 717/min active (checkpoint chunks, disk map, manifests, alarms); quiet minutes write only the alarm row | ~86,000 | ~2.6 M | $2.58 |
| Requests: alarm ticks + API calls | ~1,500 | ~45,000 | $0.01 |
| SQLite storage at steady state (retention x measured bytes per checkpoint; estimate) | | 0.3-1 GB | $0.06-0.20 |

So about **$3 per machine-month at list price**, dominated by rows written
during active use,
and **inside the Paid plan's included usage** for roughly 13 such machines
(duration) or 19 (rows). A sleeping machine costs only its storage. A
machine kept busy 24/7 is 324,000 GB-s, about $4.05 of duration per month,
plus rows for its checkpoints. R2 is used only when sharing, branching or
diffing: a branch writes a few 8 MB packs (Class A, $4.50 per million) and
stores them until the transfer finishes. Quiet minutes cost almost no
rows, since a guest that does nothing is not checkpointed again. The
biggest remaining lever is the checkpoint interval during active use: 60 s
instead of 30 s roughly halves rows written, at the price of a 70 s
instead of 40 s eviction-loss bound.

## License and credits

backspin's own code is MIT ([LICENSE](LICENSE)).

- [unkernel](https://github.com/pithings/unkernel) by Pooya Parsa: the JS SDK
  is MIT; the kernel bundle `unkernel.wasm` (shipped inside the Worker) is
  Linux, GPL-2.0, with Alpine's busybox (GPL-2.0). Its complete source is
  Linux 7.3.4 plus the patches in
  [pithings/unkernel `kernel/patches/linux`](https://github.com/pithings/unkernel/tree/3ef745b/kernel/patches/linux)
  at commit `3ef745b`, the commit the npm package
  `unkernel@0.3.0-261130-3ef745b` was built from; `./setup.sh` there rebuilds
  it. Written offer: on request we provide the same source (or the URL above
  for as long as it is up) for three years from each deployment.
- The Alpine image is the unkernel release's `alpine.erofs`; its packages
  keep their own licenses.
- `patches/unkernel@0.3.0-261130-3ef745b.patch` re-does fixes first found
  by [ivarvong/unkernel-worker](https://github.com/ivarvong/unkernel-worker)
  and its unkernel fork (MIT) for running unkernel in Durable Objects;
  [acoyfellow/spore](https://github.com/acoyfellow/spore) (MIT) showed Linux
  with persistent files in a Durable Object.
