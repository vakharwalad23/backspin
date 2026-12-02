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
echo 'ADMIN_TOKEN=pick-a-long-random-string' > packages/worker/.dev.vars
pnpm --filter @backspin/worker dev             # http://localhost:8787

curl -X POST -H 'authorization: Bearer pick-a-long-random-string' localhost:8787/v1/projects
# {"project":"p...","key":"bsk_p..._..."}   <- the API key, shown once
```

Open http://localhost:8787, paste the key, press New. Deploy with
`images/upload-alpine.sh --remote`, `wrangler secret put ADMIN_TOKEN` and
`pnpm --filter @backspin/worker deploy` (Workers Paid; the Worker is
`backspin-dev`).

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

## CLI

`packages/cli` (Node 24, no dependencies; `pnpm --filter backspin build`,
then `node packages/cli/dist/bin.js` or `npm link`):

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

## Limits

- **Outbound TCP only.** The guest's TCP goes out through the Durable
  Object (`cloudflare:sockets`) and names resolve over DNS-over-HTTPS, so
  `apk add`, `git clone` and `curl` work. No inbound connections, no UDP
  beyond DNS, no ICMP, and `cloudflare:sockets` refuses private ranges and
  Cloudflare's own IPs (sites behind Cloudflare are unreachable over TCP).
  Open connections reset on rewind and restart.
- **Interpreter only.** workerd cannot compile wasm at run time, so
  unkernel's JIT is off: guest code runs about 2x slower than with it.
- **48 MiB guest memory** by default (36 MiB usable; 48-96 with
  `memoryMiB`). One 128 MB isolate can host several Durable Objects, so
  larger guests risk out-of-memory resets when two land together.
- **Eviction loses at most one checkpoint interval plus one tick** (30 s +
  10 s by default) of guest work; idle sleeps lose nothing.
- **Rewind restarts the object**: open terminals reconnect; TCP connections
  and `exec` calls in flight are reset (unkernel's restore semantics).
- **Diff compares file contents and existence**, not permissions or times.
- **A share link is a bearer secret**: anyone with it can open forks until
  it is revoked (`DELETE /v1/shares/:id`) or expires.
- Not for untrusted guests yet: a guest shares an isolate with the Worker's
  bindings, so an escape from the kernel would reach them.

## License and credits

backspin's own code is MIT.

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
