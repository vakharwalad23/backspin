# Architecture

## Components

    clients: web UI, CLI, MCP agents, REST
          |  HTTPS / WebSocket, bearer API key
    Worker (packages/worker/src/index.ts)
      router, auth, static assets (packages/web), MCP endpoint, hourly cron
          |  Durable Object RPC (+ fetch for WebSocket upgrades)
    Project DO (one per project)        Machine DO (one per machine, fork, diff helper)
      API key hashes, machine list,       unkernel kernel (jit off, 48 MiB guest)
      share list                          data disk = ChunkedDisk over its SQLite
                                          checkpoint engine (packages/core)
          |                                       |
          +------------- R2 (BLOBS) --------------+
            images/  pinned Alpine erofs (read whole, cached per isolate)
            packs/   shared tier: immutable ~8 MB packs of chunks (branch, share, diff)
            shares/  share records (manifest + expiry)
            transfers/  in-flight transfers (branch hydration, diff)

`packages/engine` holds the machine itself (`MachineEngine`: boot,
restore, checkpoint, exec, jobs, diff, terminal, ticks), the service layer
and the REST router, written against three interfaces: `MachineHost`
(SQLite, the pack store, records, the image, starting a kernel, the
network, alarms, wiping and resetting the machine's process),
`Directory` (reaching machines, projects and records by name) and
`RouterHost` (rate limits, static assets, terminal transport, MCP). The
Worker is one set of adapters (Durable Objects, R2, `cloudflare:sockets`);
a Node host is another.

**The Node host** (`packages/node`) serves the same router from
`node:http` and terminals from `ws`. Each awake machine runs a
`MachineEngine` in its own worker thread (unkernel runs one kernel per
thread, and terminating the thread is how a reset frees a stopped kernel,
as `ctx.abort()` does on Cloudflare); the main thread talks to it over a
message port (calls, HTTP for the port proxy, terminal frames). State is
files: a node:sqlite database per machine and per project, packs and
records under the data directory. Alarms are stored in each machine's
database and a timer in its thread; at startup the server wakes the
machines that had one pending. The JIT is on, since Node compiles wasm at
run time; Node 24 needs `--experimental-wasm-jspi`, which the server sets
before starting any thread.

`packages/core` holds everything below that does not depend on any runtime:
chunking, manifests, the SQLite schema, the chunked disk, checkpoint
capture and restore, retention and GC. It talks to storage through a
synchronous `Sql` interface (Durable Object SQLite or `node:sqlite`) and an
async `PackStore` (R2 or a directory), so the same engine and the
same test suite run on Node.

## Machine state

A machine is two things:

- **Volatile**: the running kernel in the object's memory (guest RAM,
  processes, the page cache). Lost on any eviction or restart.
- **Durable**, in the object's SQLite (`packages/core/src/machine-store.ts`):
  - `chunks`: content-addressed chunks (16 KiB of memory, 64 KiB of disk), keyed by a
    128-bit truncated SHA-256.
  - `disk_head`: the live data disk's chunk map (chunk index -> hash).
  - `manifests`: one row per checkpoint: full memory chunk list, full disk
    chunk map, the kernel's host values (JSON), sizes, reason, label.
  - `meta`: config, head checkpoint, restore target, jobs, disk generation.

The guest has two disks: the Alpine image (read-only erofs from R2) and
the data disk (ext4, 4 GiB sparse, started from the template bundled in
`unkernel.wasm`). The root filesystem is an overlay whose upper layer
lives on the data disk, so everything the guest changes is on the data
disk.

## Flows

**Create.** `POST /v1/machines` registers the machine with its Project DO,
then `Machine.init()` stores the config and boots: fetch the image (once
per isolate), start the kernel, wait for the guest's exec service, write
the prompt hook to `/etc/profile.d`, take a `boot` checkpoint, arm the
alarm tick.

**Exec.** `vm.exec("sh", ["-c", cmd])` over the SDK's kwtty channel
(vsock), as root, with a timeout. With `checkpoint: true` (always for MCP)
a checkpoint is taken first, so the step can be undone.

**Data disk writes.** The guest writes 4 KiB blocks; `ChunkedDisk` keeps
dirty 64 KiB chunks in memory. On every guest flush (ext4 commits every
second) it hashes the dirty chunks, stores new ones and updates
`disk_head` in one transaction. Identical chunks are stored once.

**Checkpoint.** In the op queue: a host-side sync (`vm.sync()`, an
interrupt, so no process is forked; the disk map is then complete on its
own), then `vm.snapshot({ liveMemory, commit, hold })`.
The kernel parks every task; the disk is sealed (its last dirty chunks
stored); `commit` walks the live memory in 16 KiB chunks, zeroes pages the
kernel reported free, hashes each and stores only chunks the machine lacks,
then writes the manifest with the sealed disk map. `hold` returns
"continue", so the guest resumes; nothing is copied in full.

**Rewind** (to a checkpoint id, or to a time: the newest checkpoint at or
before it). The Worker resolves the target, then the DO records
`restore_target`, waits until it is durable and `ctx.abort()`s itself. A stopped kernel keeps its
memory until the isolate dies, so a fresh object is the only clean way to
start another kernel. The next call boots by restore: hydrate memory
chunks, reset `disk_head` to the manifest's map, start the kernel with
`restore: { memoryBytes, fillMemory }`, which copies chunks straight into
the new kernel's memory. Processes, files and the page cache come back;
TCP connections and exec sessions in flight are reset.

**Branch.** Checkpoint (or resolve) on the source, publish its chunks to
R2 and init a new machine with the manifest and each chunk's location.
Publishing packs chunks the source has not published yet into ~8 MB
objects (`packs/<hash of the pack>`); chunks in packs that still exist are
reused, and the source remembers locations in its `remote` table. The new
machine pins the manifest, restores from it (memory chunks pulled whole
pack by whole pack, disk chunks by range read on demand) and copies the
rest in the background on alarm ticks, then drops its `transfers/` record.
The two machines share nothing after that.

**Diff.** Both moments' disk chunks are published; a helper Machine DO
boots the base shell with three read-only disks (image, A, B), mounts
both data disks with `noload`, builds read-only overlays of each upper
layer over the image, and compares only the paths either upper layer
names (`cmp` for files present in both). Output: added, removed, changed
paths, plus how many disk chunks differ. The helper wipes itself after,
and an alarm wipes it after 10 minutes if the Worker died mid-diff.

Objects create their SQLite tables on their first write, never in the
constructor, so a request that names a machine, fork or project that was
never created leaves no storage behind. Records read back from SQLite
(machine config, jobs) and R2 (shares, transfers) are validated with zod;
the hourly sweep skips a run rather than guess at a damaged record.

**Share.** Pin the checkpoint, publish its chunks, write
`shares/<id>.json` (the manifest, project, expiry) and list it in the
Project DO. The share id (128-bit random) is the secret. Opening
`/s/<id>` serves `share.html`, which `POST`s `/s/<id>/forks`: a fresh
Machine DO of kind `fork` restores the moment with a TTL (30 min, at least
1 min) and serves a terminal. The fork's alarm deletes it at expiry. The
original is never touched.

**Slicing and eviction.** The kernel runs in the object's event loop
(the patched SDK yields through timers). Each alarm tick (10 s) is a new
invocation, which resets the CPU budget (`limits.cpu_ms` 300000), keeps
the object resident and does housekeeping: poll jobs, hydrate branches,
periodic checkpoints, GC hourly. The alarm re-arms first, so a crash
mid-tick does not end the chain. After a restart or deploy, the next tick
(or request) finds no kernel and resumes from the latest checkpoint.

A periodic checkpoint is taken only if something happened since the last
one: user activity (an API call, terminal input), a disk flush that
changed chunks, CPU-bound guest work (the kernel's yield counter rises;
an idle guest yields 0 times in 10 s, a busy loop about 450, measured
2026-12-02) or a running job. The interval is `checkpointIntervalMs`
(30 s) while a user was active in the last minute or a job runs, and four
times that for background work alone. So an eviction loses at most 40 s
of a job's or an active user's work and at most 130 s of other CPU-bound
or disk-writing background work. Changes that touch only memory and use
little CPU (a daemon answering the network, files in `/dev/shm`, dirty
pages not yet written back) count as quiet: until the next active or idle
checkpoint, an eviction can lose up to `idleMs` (5 min) of those.

**Idle.** No API call, terminal input or running job for `idleMs`
(5 min): checkpoint (`idle`), mark sleeping, delete the alarm, abort. A
sleeping machine costs storage only; the next request restores it.

**Jobs.** `POST /jobs` checkpoints, starts the command detached
(`setsid`), and checkpoints again with the job running, so an eviction
at any point after the call returns resumes it. Its pid, output and exit code live under
`/var/lib/backspin/jobs`. The machine stays awake while a job runs; ticks
poll for the exit code, and a job whose process is gone without one ends
as lost (exit code null). A job is part of the guest, so it survives
restarts with its process; a rewind to before it started forgets it.

**Kernel exit.** If the guest powers off, reboots or the kernel panics,
the object drops itself; the next call resumes from the latest checkpoint.
A restore that fails (a snapshot from another kernel build) cold-boots the
checkpoint's disk and takes a fresh `boot` checkpoint, so it is not retried.

**Prompt hook.** `/etc/profile.d/kw-zz-backspin.sh` prefixes PS1 with
`$(bs-prompt)`, an SDK host command. After terminal input, the next prompt
(a command finished) takes a `prompt` checkpoint, debounced to one per 5 s.

**GC and retention.** Hourly per machine (and `POST /gc`): keep the newest
50, one per hour for 24 h, one per day for 30 days, plus pinned (shared,
branch points, imported) and the head; delete the other manifests, then
every chunk no remaining manifest or the live disk map references (a
pending restore target is protected like the head). Pins are reference
counted in a `pins` table: a share pins its checkpoint as `share:<id>`, a
branch as `branch:<machine>`, a diff as `diff:<helper>` and an imported
checkpoint as `origin`; revoking or expiring the share, deleting the
branch, finishing the diff or finishing hydration removes exactly that
pin. A manual checkpoint with a label stays pinned. The
hourly cron sweeps `packs/` in R2: live = packs named by unexpired shares
and open transfers; others older than 1 h are deleted. A source that finds
its recorded pack gone republishes those chunks.

## Decisions

- **16 KiB memory chunks, 64 KiB disk chunks.** Rows written are billed,
  bytes are stored; smaller chunks trade one for the other. Measured on
  2026-12-02 (local workerd, 64 MiB guest, units changed per checkpoint):

  | workload | 4 KiB | 16 KiB | 64 KiB | 256 KiB |
  | --- | --- | --- | --- | --- |
  | idle, 5 s | 106 (0.4 MB) | 81 (1.3 MB) | 51 (3.3 MB) | 26 (6.8 MB) |
  | one small exec | ~750 (3.0 MB) | ~290 (4.6 MB) | ~115 (7.4 MB) | ~44 (11 MB) |
  | 8 MB write + `find /` | ~3400 (13.6 MB) | ~960 (15.4 MB) | ~290 (19 MB) | ~90 (23.6 MB) |

  16 KiB rewrites about 2.5x fewer bytes than 64 KiB for about 2.5x the
  rows, while 4 KiB multiplies rows (and SHA-256 calls) again for little
  more. Guest disk writes are mostly sequential (journal, extents), so
  the disk keeps 64 KiB. `POST /checkpoints {"analyze": true}` reports
  these counts for any machine.
- **WebCrypto SHA-256, truncated to 128 bits.** On 16 KiB chunks it hashed
  about 1.0 GB/s against 0.95 GB/s for hash-wasm's BLAKE3 (Node 24,
  2026-12-02; about 50 ms per 48 MiB guest either way), and BLAKE3 in wasm
  would have to be a static module import, since workerd cannot compile wasm
  at run time. 2^64 chunks before a likely collision is far beyond any
  machine's history.
- **Whole-image fetch, not range reads.** The Alpine erofs is 4 MB and boot
  touches most of its metadata; one R2 GET per isolate is cheaper than
  dozens of range reads.
- **Rewind by restart.** Avoids a `dispose()` patch to the SDK and makes
  rewind, eviction recovery and deploy recovery one code path.
- **R2 as the shared tier, on demand, in packs.** Chunks reach R2 only when
  a branch, share or diff needs them. The first version wrote one object
  per chunk (deduped across machines): a branch took 78 s and a fork 22 s
  in production (2026-12-02), one R2 round trip per chunk. Packs of ~8 MB
  make a transfer a handful of PUTs and GETs; dedupe is then per source
  machine, which is where nearly all sharing happens anyway.
- **Network through the object.** `packages/worker/src/net.ts` gives the
  SDK's user-mode TCP/IP stack a backend: TCP via `cloudflare:sockets`, DNS
  via DNS-over-HTTPS. unkernel restores a snapshot only onto the devices it
  had, so a restore attaches the network only when the checkpoint has one
  (checkpoints from before the network existed cold-boot instead).
