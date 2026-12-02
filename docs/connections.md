# Connections

What passes between the pieces, and in what shape.

## Client -> Worker

HTTPS JSON. Every `/v1` and `/mcp` call carries
`Authorization: Bearer bsk_<project>_<secret>` (`project` = `p` + 12 hex,
`secret` = 48 hex). A key reaches every machine of its project, or only
the machines it was created for; such a key cannot create machines or
manage keys (403) and sees other machines as missing (404). Each key may
make 600 requests a minute, and each client address 20 share-fork or
share-terminal requests a minute (429 beyond). WebSockets (browsers cannot set headers) offer the key
as a subprotocol: `Sec-WebSocket-Protocol: backspin, bsk_...`; the server
answers `backspin`. Every response has `x-trace-id`; a client may send its
own (up to 32 chars). Errors are `{ "error": string, "trace": string }`;
503 means the machine was reset during the call (or its disk failed): what
it did since its latest checkpoint is gone, and the next call resumes from
there.

| Route | Body / query | Returns |
| --- | --- | --- |
| `POST /v1/projects` (admin token) | `{ label? }` | `{ project, key }` |
| `POST /v1/admin/sweep-objects` (admin token) | `{ ids: [64-hex DO ids], dryRun? (default true) }` | `[{ id, verdict: kept/orphan/empty, why, wiped }]` |
| `GET /v1/keys` (full key) | | `[{ id, label, createdMs, machines }]` (`machines` null: the whole project) |
| `POST /v1/keys` (full key) | `{ label?, machines? }` | `{ id, key }`, the key shown once; with `machines` it reaches only those |
| `POST /v1/keys/:id/rotate` (full key) | | `{ id, key }`: new secret, same id and scope; the old one is refused from then on (terminals already open stay open) |
| `DELETE /v1/keys/:id` (full key) | | `{ ok }` |
| `GET /v1/machines` | | `[{ id, name, createdMs, parentMachine, parentCheckpoint }]` (only the key's machines) |
| `POST /v1/machines` | `{ name?, memoryMiB? (48-96) }` | MachineInfo |
| `GET /v1/machines/:id` | | MachineInfo |
| `DELETE /v1/machines/:id` | | `{ ok }` |
| `POST /v1/machines/:id/wake` | | MachineInfo |
| `POST /v1/machines/:id/restart` | | MachineInfo (resumed from the latest checkpoint) |
| `POST /v1/machines/:id/exec` | `{ cmd, stdin?, timeoutMs?, checkpoint? }` | `{ stdout, stderr, exitCode, signal, checkpoint, ms }` (`ms` is the host's clock; on Cloudflare it moves only at I/O, so a CPU-bound command reports less than it took) |
| `GET /v1/machines/:id/checkpoints` | | `[Checkpoint]` oldest first |
| `POST /v1/machines/:id/checkpoints` | `{ label?, analyze? }` | Checkpoint (+ `churn`: units changed per chunk size since the last analyzed one) |
| `POST /v1/machines/:id/rewind` | `{ checkpoint }` or `{ at }` (ms or ISO) | `{ checkpoint, machine }` |
| `POST /v1/machines/:id/branch` | `{ checkpoint? , at?, name? }` (default: now) | MachineInfo of the new machine |
| `GET /v1/machines/:id/diff` | `from`, `to` ids or `fromAt`, `toAt` (default to: now) | `{ from, to, entries: [{ path, change }], chunksChanged }` |
| `POST /v1/machines/:id/shares` | `{ checkpoint?, at?, ttlMinutes? }` | `{ id, url, machine, checkpoint, createdMs, expiresMs }` |
| `GET /v1/shares`, `DELETE /v1/shares/:id` | | share list / `{ ok }` |
| `POST /v1/machines/:id/jobs` | `{ cmd }` | `{ id, startedMs, done, exitCode }` |
| `GET /v1/machines/:id/jobs[/:job]` | | job list / job with `log` (last 64 KiB) |
| `POST /v1/machines/:id/gc` | | MachineInfo |
| `GET /v1/machines/:id/terminal` | WebSocket, `cols`, `rows` | terminal stream |
| `ANY /v1/machines/:id/ports/:port/<path>` | any body | the guest server's response; 502 if nothing listens on its 127.0.0.1:port. `Authorization`, cookies and `cf-*` headers are not forwarded. HTTP/1.1 only: no TLS, no WebSocket upgrades |
| `GET /s/:share` | | share page (no auth: the id is the secret) |
| `GET /s/:share/info` | | `{ checkpoint, createdMs, expiresMs, label, at }` |
| `POST /s/:share/forks` | `{ ttlSeconds? }` (60-1800) | `{ fork, expiresMs }` |
| `GET /s/:share/forks/:fork/terminal` | WebSocket | terminal stream |
| `POST /mcp` | MCP Streamable HTTP (stateless) | tools below |

Checkpoint: `{ id, parent, createdMs, uptimeMs, reason, label, kernel,
bytesNew, bytesTotal, chunksNew, chunksTotal, pinned }`, plus `resumable`
in timelines (taken by this Worker's kernel build). `reason` is one of `boot`,
`manual`, `exec`, `periodic`, `prompt`, `idle`, `job`; manual checkpoints
with a label are pinned (kept past retention). MachineInfo: `{ id, name, kind, state, createdMs, expiresMs,
head, checkpoints, storedChunks, storedBytes, written: { rows, bytes, chunks },
guestActivity: { switches, idles, yields } | null, jobs }` (`written` counts
SQLite writes since the object last started; `guestActivity` is the guest
scheduler's counters, null while asleep).

Terminal stream: binary frames are terminal bytes both ways; a text frame
`{"type":"resize","cols":N,"rows":N}` resizes; other text frames are input.

MCP tools: `machine_create {name?}`, `machine_list`, `exec {machine, cmd,
stdin?, timeoutMs?}` (always checkpoints first), `checkpoint {machine,
label?}`, `timeline {machine}`, `rewind {machine, checkpoint? | at?}`,
`branch {machine, checkpoint?, at?, name?}`, `diff {machine, from?,
fromAt?, to?, toAt?}`. Results are the REST JSON as text content.

## Worker -> Durable Objects

RPC on stubs. Machine methods and the Project methods that log take the
trace id first.

- Project DO, named by project id: `createKey(label, machines)`,
  `verifyKey(secret)` (compares SHA-256 hashes, returns the key's id and
  scope), `listKeys`, `rotateKey`, `revokeKey`, `addMachine`, `removeMachine`, `hasMachine`,
  `getMachine`, `listMachines`, `addShare`, `getShare`, `listShares`,
  `removeShare`. Tables are created by the first write.
- Machine DO, named `<project>/<machine>` (a key for one project cannot name
  another's machine), `share/<share>/<fork>` for forks, `helper/<id>` for
  diff helpers: `init(cfg, fromManifest?)`, `info`, `wake`, `exec`,
  `checkpoint`, `timeline`, `resolve`, `rewind(checkpoint)` (resets the
  object once the target is durable, so the call itself fails), `restart`,
  `exportCheckpoint(id, {pinRef, diskOnly})`, `unpin(ref)`, `startJob`, `job`, `httpPort`, `runGc`,
  `diffDisks(a, b)`, `adminInfo`, `destroy`, `wipe`; `fetch` for the
  terminal WebSocket (with `x-trace-id`).

RPC keeps only an error's message, so Machine errors read `"[status]
message"` and the Worker turns them back into HTTP statuses.

A manifest crosses RPC and R2 as `WireManifest` (JSON):
`{ id, parent, createdMs, uptimeMs, reason, label, memory: { bytes,
chunkSize, hashes: [hex32] }, disk: { size, chunkSize, gen, entries:
[[index, hex32]] }, host: string, bytesNew, bytesTotal, chunksNew,
chunksTotal, pinned, locations: [[hex32, "packs/<hex32>", offset, length]] }`. `host` is the kernel snapshot without memory,
Uint8Arrays as `{"$u8": base64}`. `fromWire` validates hashes and indices.

## Durable Object <-> SQLite (Machine)

    chunks     (hash TEXT PK, data BLOB, created_ms)
    manifests  (id PK, parent, created_ms, uptime_ms, reason, label,
                memory_bytes, memory_chunk (16384), memory BLOB (16 B per chunk),
                disk_size, disk_chunk, disk_gen, disk BLOB (u32 index +
                16 B hash per entry), host TEXT, bytes_new, bytes_total,
                chunks_new, chunks_total, pinned, kernel (unkernel version;
                added to older databases on open))
    disk_head  (idx INTEGER PK, hash TEXT)
    meta       (key PK, value): config, state, head, restore_target,
               hydrate, jobs, gen, disk_gen, mono0
    remote     (hash PK, pack, off, len): where a chunk sits in R2 (published
               by this machine, or imported with a branch's manifest)
    pins       (checkpoint, ref) PK both: who still needs a checkpoint
               (share:<id>, branch:<machine>, diff:<helper>, origin)

The all-zero hash means "zeros": never stored. A disk index with no entry
reads from the template.

Project SQLite: `keys (id, hash, label, created_ms, machines)` (`machines`:
JSON list or NULL), `machines (id, name,
created_ms, parent_machine, parent_checkpoint)`, `shares (id, machine,
checkpoint, created_ms, expires_ms)`.

## Durable Object <-> R2

| Key | Writer | Reader | Content |
| --- | --- | --- | --- |
| `images/alpine-3.24.4-1126495fedd7c694.erofs` | `images/upload-alpine.sh` | every machine, once per isolate (SHA-256 checked) | erofs image |
| `packs/<hash>` | `exportCheckpoint` (chunks not yet published; HEAD checks that recorded packs still exist) | branches, forks, diff helpers (whole pack, or a range per chunk) | concatenated chunks, ~8 MB |
| `shares/<id>.json` | share | `/s/` routes, cron GC | `{ id, machine, checkpoint, createdMs, expiresMs, project, manifest }` |
| `transfers/<machine>.json` | branch/fork init | cron GC | the WireManifest being hydrated |
| `transfers/<helper>.json` | diff | cron GC | `{ id, a, b, expiresMs }` |

## Node host

The router is the same; `RouterHost` and `Directory` are implemented over
local state:

| Piece | Where |
| --- | --- |
| machine database | `<data>/machines/<name with / as ~>.sqlite` (node:sqlite, WAL), plus `host_alarm (at)` |
| project database | `<data>/projects/<project>.sqlite`, created on its first write |
| packs | `<data>/packs/<hash>` (`fsPackStore`) |
| records | `<data>/records/shares/*.json`, `<data>/records/transfers/*.json` (a diff's record names its source project and machine) |
| image | `<data>/images/<sha256>.erofs`, downloaded from the unkernel release |

Main thread <-> machine thread (`packages/node/src/protocol.ts`): `call`
(an engine method and its arguments) answered by `result`; `http` (method,
headers, body bytes) answered by `http-result`; `term-open`, `term-in`,
`term-close` and `term-out`, `term-closed` for terminals; `reset` from the
thread asks the server to terminate it. Rate limits are in-memory windows
in the server process. The port proxy buffers bodies whole to cross the
thread boundary: up to 32 MiB each way (413 for a larger request, 502 for
a larger response), and 504 when the guest has not answered in 60 s.

## Durable Object <-> guest (unkernel)

- Disks: kwblk. `wda` = image (`ImageDisk`, read-only), `wdb` = data disk
  (`ChunkedDisk`). Diff helpers: `wda` image, `wdb`/`wdc` read-only data
  disks of the two moments.
- Exec and terminals: the SDK's kwtty over vsock port 1022 (`vm.exec`,
  `vm.spawn` with a pty).
- Guest ports: `vm.fetch()`, HTTP/1.1 over a kwtty connection to the guest's
  127.0.0.1:<port>, one connection per request.
- Host command `bs-prompt` (SDK `commands`, `/run/kw/bin`): called from PS1.
- Snapshot/restore through the patched SDK: `snapshot({ liveMemory, commit,
  hold })` and `restore: { memoryBytes, fillMemory }`.
- Network: kwnet with the SDK's NetStack (DHCP gives 10.0.2.15); guest TCP
  -> `cloudflare:sockets connect()` from the DO, guest DNS -> DoH GET
  `https://cloudflare-dns.com/dns-query?type=A`.
