import { z } from "zod";
import { captureCheckpoint, restorableSnapshot, type LiveSnapshot } from "@backspin/core/checkpoint";
import { ChunkSource, publishChunks } from "@backspin/core/chunks";
import { churnBySize, pageFingerprints } from "@backspin/core/churn";
import { ChunkedDisk } from "@backspin/core/disk";
import { collect } from "@backspin/core/gc";
import { toHex } from "@backspin/core/hash";
import { createLogger, type Logger } from "@backspin/core/log";
import { MachineStore } from "@backspin/core/machine-store";
import { ZERO_HASH, fromWire, manifestHashes, toWire, wireLocations, type CheckpointReason, type Manifest, type ManifestSummary, type WireManifest } from "@backspin/core/manifest";
import { DEFAULT_RETENTION } from "@backspin/core/retention";
import type { Sql } from "@backspin/core/storage";
import type { MachineHost, TerminalSocket, Vm } from "./host.ts";
import { IMAGE, ImageDisk } from "./image.ts";
import { DEFAULT_MEMORY_MIB, DISK_CHUNK, KERNEL_VERSION, MEMORY_CHUNK, asKernelRestore, dataDiskTemplate, type DataTemplate } from "./kernel.ts";
import { OpQueue } from "./queue.ts";
import { attachTerminal } from "./terminal.ts";

export type MachineKind = "machine" | "fork" | "helper";

const MachineConfigSchema = z.object({
	id: z.string().regex(/^[mf][0-9a-f]{12,24}$/),
	project: z.string().regex(/^p[0-9a-f]{12}$/),
	name: z.string().max(64),
	kind: z.enum(["machine", "fork", "helper"]),
	memoryMiB: z.number().int().min(48).max(96),
	createdMs: z.number(),
	/** Deleted at this time (forks and helpers). */
	expiresMs: z.number().nullable(),
	/** Periodic checkpoints while active: the most guest work an eviction can lose. */
	checkpointIntervalMs: z.number().int().positive(),
	/** No activity for this long: checkpoint and sleep. */
	idleMs: z.number().int().positive(),
});

export type MachineConfig = z.infer<typeof MachineConfigSchema>;

const JobsSchema = z.array(z.object({ id: z.string(), startedMs: z.number(), done: z.boolean(), exitCode: z.number().nullable() }));

export interface MachineInfo {
	id: string;
	name: string;
	kind: MachineKind;
	state: "running" | "sleeping";
	createdMs: number;
	expiresMs: number | null;
	head: string | null;
	checkpoints: number;
	storedChunks: number;
	storedBytes: number;
	/** SQLite rows and bytes this object wrote since it last started (chunks, disk map, manifests, meta; alarms excluded). */
	written: { rows: number; bytes: number; chunks: number };
	/** The guest scheduler's counters since this kernel started (null while asleep). */
	guestActivity: { switches: number; idles: number; yields: number } | null;
	jobs: JobInfo[];
}

export interface ExecRequest {
	cmd: string;
	stdin?: string;
	timeoutMs?: number;
	/** Checkpoint right before running (agents get undo for free). */
	checkpoint?: boolean;
}

export interface ExecResponse {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: number | null;
	checkpoint: string | null;
	ms: number;
}

export type JobInfo = z.infer<typeof JobsSchema>[number];

export interface DiffEntry {
	path: string;
	change: "added" | "removed" | "changed";
}

const TICK_MS = 10_000;
/** A diff helper wipes itself after this even if the Worker that started it died. */
export const HELPER_TTL_MS = 10 * 60_000;
const GC_EVERY_MS = 3_600_000;
const PROMPT_DEBOUNCE_MS = 5_000;
const EXEC_TIMEOUT_MS = 300_000;
const JOB_DIR = "/var/lib/backspin/jobs";
const MAX_OUTPUT = 1 << 20;

const SNAP_RETRIES = 5;
const QUIET_YIELDS = 5;
const USER_ACTIVE_MS = 60_000;
// Each prompt runs the bs-prompt host command, so the host knows a command just finished.
const PROMPT_HOOK = `case "$PS1" in *bs-prompt*) ;; *) PS1='$(bs-prompt)'"$PS1" ;; esac`;

const DEFAULTS = { checkpointIntervalMs: 30_000, idleMs: 300_000 };

function clip(s: string): string {
	return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) : s;
}

function shellQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * One Linux machine and its history. The kernel lives only in memory; the
 * SQLite database holds the data disk's chunks and every checkpoint, so a
 * restarted host resumes from its latest checkpoint.
 */
export class MachineEngine {
	private readonly sql: Sql;
	private storeCache: MachineStore | null = null;
	private chunksCache: ChunkSource | null = null;
	private readonly queue = new OpQueue();
	private vm: Vm | null = null;
	private disk: ChunkedDisk | null = null;
	/** Set once the data disk failed an operation: the guest got EIO, so its state is no longer trustworthy. */
	private diskFailure: string | null = null;
	private booting: Promise<void> | null = null;
	private lastActivityMs = Date.now();
	private lastCheckpointMs = 0;
	private lastGcMs = Date.now();
	/** What happened since the last checkpoint: new disk chunks, flushes that changed the disk, user activity. */
	private sinceCheckpoint = { bytes: 0, chunks: 0, flushes: 0, touched: false, yields: 0 };
	private promptDirty = false;
	private hydrating = false;
	private prints: Uint32Array | null = null;

	constructor(private readonly host: MachineHost) {
		this.sql = host.sql;
	}

	/** Created on first use: a request for an object that was never created must not create storage. */
	private get store(): MachineStore {
		return (this.storeCache ??= new MachineStore(this.sql));
	}

	private get chunks(): ChunkSource {
		return (this.chunksCache ??= new ChunkSource(this.store, this.host.packs));
	}

	private exists(): boolean {
		return this.storeCache !== null || MachineStore.exists(this.sql);
	}

	private configOrNull(): MachineConfig | null {
		const raw = this.exists() ? this.store.getMeta("config") : null;
		return raw ? MachineConfigSchema.parse(JSON.parse(raw)) : null;
	}

	private config(): MachineConfig {
		const cfg = this.configOrNull();
		if (!cfg) throw new MachineError(404, "no such machine");
		return cfg;
	}

	private logger(trace: string): Logger {
		const cfg = this.configOrNull();
		return createLogger({ trace, machine: cfg?.id, project: cfg?.project });
	}

	private head(): string | null {
		return this.store.getMeta("head");
	}

	/** Creates the machine; `from` makes it a branch or fork of another machine's checkpoint. */
	async init(trace: string, cfg: MachineConfig, from?: WireManifest): Promise<MachineInfo> {
		cfg = MachineConfigSchema.parse(cfg);
		if (this.configOrNull()) throw new MachineError(409, "machine exists");
		const log = createLogger({ trace, machine: cfg.id, project: cfg.project });
		this.store.setMeta("config", JSON.stringify(cfg));
		this.store.setMeta("state", "running");
		if (from) {
			const m = fromWire(from);
			this.store.putManifest({ ...m, pinned: false });
			this.store.addPin(m.id, "origin");
			this.store.putRemote(wireLocations(from));
			this.store.setMeta("restore_target", m.id);
			this.store.setMeta("hydrate", m.id);
			await this.host.putRecord(`transfers/${cfg.id}.json`, from);
			log.log("machine.create", { kind: cfg.kind, from: m.id });
		} else {
			log.log("machine.create", { kind: cfg.kind });
		}
		if (cfg.expiresMs) log.log("machine.ttl", { expiresMs: cfg.expiresMs });
		await this.ensureRunning(trace);
		return this.info(trace);
	}

	async info(_trace: string): Promise<MachineInfo> {
		const cfg = this.config();
		const totals = this.store.chunkTotals();
		return {
			id: cfg.id,
			name: cfg.name,
			kind: cfg.kind,
			state: this.vm ? "running" : "sleeping",
			createdMs: cfg.createdMs,
			expiresMs: cfg.expiresMs,
			head: this.head(),
			checkpoints: this.store.listManifests().length,
			storedChunks: totals.count,
			storedBytes: totals.bytes,
			written: { rows: this.store.stats.rowsWritten, bytes: this.store.stats.bytesWritten, chunks: this.store.stats.chunksWritten },
			guestActivity: this.guestActivity(),
			jobs: this.jobs(),
		};
	}

	async wake(trace: string): Promise<MachineInfo> {
		this.touch();
		await this.ensureRunning(trace);
		return this.info(trace);
	}

	private guestActivity(): { switches: number; idles: number; yields: number } | null {
		const s = this.vm?.stats();
		return s ? { switches: s.switches, idles: s.idles, yields: s.yields } : null;
	}

	private touch(): void {
		this.lastActivityMs = Date.now();
		this.sinceCheckpoint.touched = true;
	}

	private async ensureRunning(trace: string): Promise<Vm> {
		if (this.vm) return this.vm;
		this.booting ??= this.boot(trace).finally(() => {
			this.booting = null;
		});
		await this.booting;
		if (!this.vm) throw new MachineError(500, "machine did not start");
		return this.vm;
	}

	private async boot(trace: string): Promise<void> {
		const cfg = this.config();
		const log = this.logger(trace);
		this.store.setMeta("state", "running");
		const [image, tpl] = await Promise.all([this.host.image(), dataDiskTemplate(this.host.kernel)]);
		const distro = new ImageDisk(image, IMAGE.sha256.slice(0, 16));
		const target = this.store.getMeta("restore_target") || this.head();
		const manifest = target ? this.store.getManifest(target) : null;
		const net = this.host.network((msg) => log.log("net.error", { error: msg }, "warn"));
		const common = {
			memoryMiB: cfg.memoryMiB,
			distro,
			commands: { "bs-prompt": () => this.onPrompt() },
			onDiskError: (i: number, e: unknown) => log.log("disk.error", { disk: i, error: String(e) }, "error"),
		};
		const t0 = performance.now();
		let fresh = !manifest;
		if (manifest) {
			const host = JSON.parse(manifest.host) as { monotonicMs?: number; devices?: { network?: unknown } };
			this.store.setMeta("mono0", String((host.monotonicMs ?? 0) - manifest.uptimeMs));
			await this.chunks.hydrate(manifest.memory.hashes.filter((h) => h !== ZERO_HASH));
			this.store.replaceHead(manifest.disk.entries);
			this.disk = this.makeDisk(tpl, new Map(manifest.disk.entries), manifest.disk.gen);
			try {
				// unkernel restores only onto the devices the snapshot had; older checkpoints have no network.
				const withNet = host.devices?.network !== undefined ? { net } : {};
				this.vm = await this.host.startKernel({ ...common, ...withNet, restore: asKernelRestore(restorableSnapshot(this.store, manifest)), disks: [this.disk] });
				this.store.setMeta("head", manifest.id);
				this.store.setMeta("restore_target", "");
				this.forgetJobsAfter(manifest.createdMs);
				log.log("machine.restore", { checkpoint: manifest.id, reason: manifest.reason });
			} catch (e) {
				// A snapshot from another kernel build cannot resume; the disk it pairs with still boots.
				log.log("machine.restore_failed", { checkpoint: manifest.id, kernel: manifest.kernel, current: KERNEL_VERSION, error: String(e) }, "warn");
				this.disk = this.makeDisk(tpl, new Map(manifest.disk.entries), manifest.disk.gen);
				this.store.setMeta("mono0", String(performance.now()));
				this.vm = await this.host.startKernel({ ...common, net, disks: [this.disk] });
				await this.waitReady();
				// The cold boot becomes the new head, so later restarts do not retry the unrestorable snapshot.
				this.store.setMeta("head", manifest.id);
				this.store.setMeta("restore_target", "");
				this.forgetJobsAfter(manifest.createdMs);
				fresh = true;
			}
		} else {
			this.disk = this.makeDisk(tpl, this.store.headMap(), Number(this.store.getMeta("disk_gen") ?? "0"));
			this.store.setMeta("mono0", String(performance.now()));
			this.vm = await this.host.startKernel({ ...common, net, disks: [this.disk] });
			await this.waitReady();
			log.log("machine.boot", { memoryMiB: cfg.memoryMiB });
		}
		const vm = this.vm;
		void vm.exited.then((r) => {
			if (this.vm !== vm) return;
			log.log("machine.exited", { kind: String(r.kind), reason: String(r.reason ?? "") }, "warn");
			// poweroff, reboot or a kernel panic: a fresh object resumes from the latest checkpoint on the next call.
			this.vm = null;
			this.disk = null;
			void this.host.reset("kernel exited");
		});
		this.lastCheckpointMs = Date.now();
		log.log("machine.ready", { bootMs: Math.round(performance.now() - t0), restored: !!manifest });
		await this.host.setAlarm(Date.now() + TICK_MS);
		if (fresh) await this.checkpointNow(trace, "boot", null);
	}

	/**
	 * A failed disk operation reaches the guest as EIO (a reset object's storage rejects everything; a
	 * shared-tier read can fail): drop this object so the next call resumes from the latest checkpoint.
	 */
	private onDiskFailure(e: unknown): void {
		if (this.diskFailure) return;
		this.diskFailure = String(e);
		this.logger("disk").log("disk.failed", { error: this.diskFailure }, "error");
		void this.host.reset("disk failed").catch(() => {});
	}

	private requireDisk(): void {
		if (this.diskFailure)
			throw new MachineError(503, `the machine's disk failed (${this.diskFailure}); nothing since its latest checkpoint is kept, and the next call resumes from there`);
	}

	private makeDisk(tpl: DataTemplate, map: Map<number, string>, gen: number): ChunkedDisk {
		return watchFailures(new ChunkedDisk({
			name: "data",
			identity: "backspin-data",
			size: tpl.size,
			chunkSize: DISK_CHUNK,
			template: tpl.template,
			store: this.store,
			chunks: this.chunks,
			map,
			gen,
			onFlush: (s) => {
				this.sinceCheckpoint.bytes += s.bytes;
				this.sinceCheckpoint.chunks += s.newChunks;
				if (s.chunks) this.sinceCheckpoint.flushes++;
			},
		}), (e) => this.onDiskFailure(e));
	}

	/** Waits for the guest's exec service and installs the prompt hook (kept on the data disk from then on). */
	private async waitReady(): Promise<void> {
		const vm = this.vm;
		if (!vm) return;
		const r = await vm.exec("sh", ["-c", `printf '%s\n' ${shellQuote(PROMPT_HOOK)} > /etc/profile.d/kw-zz-backspin.sh`], { user: "root", timeout: 60_000 });
		if (r.exitCode !== 0) throw new MachineError(500, `guest did not answer (exit ${r.exitCode})`);
	}

	private onPrompt(): string {
		if (this.promptDirty && Date.now() - this.lastCheckpointMs > PROMPT_DEBOUNCE_MS) {
			this.promptDirty = false;
			void this.checkpointNow(`prompt-${Date.now().toString(36)}`, "prompt", null).catch(() => {});
		}
		return "";
	}

	/** Checkpoints the running machine without stopping it. With `analyze`, also reports how many 4/16/64/256 KiB units changed since the previous analyzed checkpoint. */
	async checkpoint(trace: string, opts: { label?: string | null; analyze?: boolean; keep?: boolean } = {}): Promise<ManifestSummary & { churn?: Record<string, number> }> {
		this.touch();
		await this.ensureRunning(trace);
		return this.checkpointNow(trace, "manual", opts.label ?? null, opts.analyze ?? false, opts.keep ?? false);
	}

	/** `keep` pins the checkpoint past retention: a user labelled it. */
	private checkpointNow(trace: string, reason: CheckpointReason, label: string | null, analyze = false, keep = false): Promise<ManifestSummary & { churn?: Record<string, number> }> {
		return this.queue.run(async () => {
			this.requireDisk();
			const vm = this.vm, disk = this.disk;
			if (!vm || !disk) throw new MachineError(409, "machine is not running");
			const log = this.logger(trace);
			// Dirty guest pages reach the disk first, so each checkpoint's disk map stands on its own (diff, cold boot).
			// The host-side sync raises an interrupt; an exec of `sync` would fork processes and churn memory.
			if (!(await vm.sync({ timeout: 5000 }))) log.log("checkpoint.sync_failed", {}, "warn");
			let manifest: Manifest | null = null;
			let churn: Record<string, number> | undefined;
			let lastError: unknown = null;
			for (let attempt = 0; attempt < SNAP_RETRIES && !manifest; attempt++) {
				if (attempt) await new Promise((r) => setTimeout(r, 200 * attempt));
				try {
					const since = this.sinceCheckpoint;
					await (vm.snapshot as (o: object) => Promise<unknown>)({
						liveMemory: true,
						dropCaches: false,
						commitTimeoutMs: 120_000,
						commit: async (snap: LiveSnapshot, signal: AbortSignal) => {
							if (analyze) {
								const next = pageFingerprints(snap.memory, snap.freePages);
								if (this.prints) churn = churnBySize(this.prints, next);
								this.prints = next;
							}
							manifest = await captureCheckpoint(this.store, snap, { size: disk.size, chunkSize: disk.chunkSize, gen: disk.gen, map: disk.map }, {
								reason, label, parent: this.head(), chunkSize: MEMORY_CHUNK, monoOriginMs: Number(this.store.getMeta("mono0") ?? "0"),
								diskBytesSince: since.bytes, diskChunksSince: since.chunks, signal, kernel: KERNEL_VERSION,
								pinned: keep,
							});
						},
						hold: () => "continue",
					});
				} catch (e) {
					lastError = e;
				}
			}
			if (!manifest) {
				log.log("checkpoint.failed", { reason, error: String(lastError) }, "error");
				throw new MachineError(503, `checkpoint failed: ${String(lastError)}`);
			}
			const m: Manifest = manifest;
			this.store.setMeta("head", m.id);
			this.sinceCheckpoint = { bytes: 0, chunks: 0, flushes: 0, touched: false, yields: vm.stats().yields };
			this.lastCheckpointMs = Date.now();
			log.child({ checkpoint: m.id }).log("checkpoint.create", { reason, bytesNew: m.bytesNew, chunksNew: m.chunksNew, bytesTotal: m.bytesTotal, ...churn });
			const { memory: _m, disk: _d, host: _h, ...summary } = m;
			return churn ? { ...summary, churn } : summary;
		});
	}

	/** `resumable`: taken by this Worker's kernel build, so a rewind brings processes back, not only the disk. */
	async timeline(_trace: string): Promise<Array<ManifestSummary & { resumable: boolean }>> {
		this.config();
		return this.store.listManifests().map((m) => ({ ...m, resumable: m.kernel === "" || m.kernel === KERNEL_VERSION }));
	}

	/** Resolves a checkpoint id, or the newest checkpoint at or before a time. */
	resolve(_trace: string, target: { checkpoint?: string; atMs?: number }): ManifestSummary {
		this.config();
		const m = target.checkpoint
			? this.store.listManifests().find((x) => x.id === target.checkpoint)
			: target.atMs !== undefined ? this.store.manifestAtOrBefore(target.atMs) : undefined;
		if (!m) throw new MachineError(404, "no such checkpoint");
		return m;
	}

	/**
	 * Rewinds in place: records the checkpoint to resume from, then drops this
	 * object, since a stopped kernel keeps its memory until the isolate dies.
	 * The call itself fails with the reset; the next call restores.
	 */
	async rewind(trace: string, checkpoint: string): Promise<void> {
		const m = this.resolve(trace, { checkpoint });
		await this.queue.run(() => {
			this.store.setMeta("restore_target", m.id);
			this.store.setMeta("state", "running");
		});
		this.logger(trace).child({ checkpoint: m.id }).log("machine.rewind", {});
		await this.host.reset("rewind");
	}

	/** Drops the in-memory kernel, as an eviction would; the next call resumes from the latest checkpoint. */
	async restart(trace: string, reason: string): Promise<void> {
		this.logger(trace).log("machine.restart", { reason });
		await this.host.reset(reason);
	}

	/** Publishes a checkpoint's chunks to the shared tier and returns its manifest. */
	/** `pinRef` keeps the checkpoint past retention until unpin(pinRef): "share:<id>", "branch:<machine>", "diff:<helper>". */
	async exportCheckpoint(trace: string, id: string, opts: { pinRef?: string; diskOnly?: boolean } = {}): Promise<WireManifest> {
		this.config();
		const m = this.store.getManifest(id);
		if (!m) throw new MachineError(404, "no such checkpoint");
		// Pinned before the slow publish, so an hourly GC meanwhile cannot drop it.
		if (opts.pinRef) this.store.addPin(id, opts.pinRef);
		const hashes = opts.diskOnly ? manifestHashes({ memory: { ...m.memory, hashes: [] }, disk: m.disk }) : manifestHashes(m);
		const { locations, packsWritten } = await publishChunks(this.store, this.host.packs, hashes);
		this.logger(trace).child({ checkpoint: id }).log("checkpoint.export", { chunks: hashes.size, packsWritten, pin: opts.pinRef?.split(":")[0] ?? null });
		return toWire(opts.diskOnly ? { ...m, memory: { ...m.memory, hashes: [] } } : m, locations);
	}

	async exec(trace: string, req: ExecRequest): Promise<ExecResponse> {
		this.touch();
		const vm = await this.ensureRunning(trace);
		const cp = req.checkpoint ? await this.checkpointNow(trace, "exec", req.cmd.slice(0, 120)) : null;
		const t0 = Date.now();
		const r = await vm.exec("sh", ["-c", req.cmd], {
			user: "root",
			input: req.stdin ?? "",
			signal: AbortSignal.timeout(Math.min(req.timeoutMs ?? EXEC_TIMEOUT_MS, EXEC_TIMEOUT_MS)),
		});
		this.touch();
		this.requireDisk();
		this.logger(trace).log("machine.exec", { exitCode: r.exitCode, checkpoint: cp?.id ?? null });
		return { stdout: clip(r.stdout), stderr: clip(r.stderr), exitCode: r.exitCode, signal: r.signal, checkpoint: cp?.id ?? null, ms: Date.now() - t0 };
	}

	/**
	 * HTTP to a server on the guest's loopback port, over vsock (the SDK's
	 * fetchOver: HTTP/1.1, one connection per request, no TLS or upgrades).
	 * The caller's credentials never reach the guest.
	 */
	async httpPort(trace: string, port: number, path: string, req: Request): Promise<Response> {
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MachineError(400, "port must be 1-65535");
		this.touch();
		const vm = await this.ensureRunning(trace);
		const headers = new Headers(req.headers);
		for (const h of ["authorization", "cookie", "host", "x-trace-id", "cf-connecting-ip", "x-forwarded-for", "x-real-ip"]) headers.delete(h);
		// WebSocket clients may carry the key as a subprotocol.
		for (const h of [...headers.keys()]) if (h.startsWith("cf-") || h.startsWith("sec-websocket-")) headers.delete(h);
		const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
		let res: Response;
		try {
			res = await vm.fetch(new Request(`http://localhost:${port}${path}`, { method: req.method, headers, body, redirect: "manual" }));
		} catch (e) {
			throw new MachineError(502, `nothing answered on guest port ${port}: ${e instanceof Error ? e.message : String(e)}`);
		}
		this.logger(trace).log("machine.http", { port, method: req.method, status: res.status });
		return res;
	}

	/** Runs a detached job that keeps the machine awake until it exits, across restarts. */
	async startJob(trace: string, cmd: string): Promise<JobInfo> {
		this.touch();
		const vm = await this.ensureRunning(trace);
		const id = `j${Date.now().toString(36)}${toHex(crypto.getRandomValues(new Uint8Array(3)))}`;
		const cp = await this.checkpointNow(trace, "job", cmd.slice(0, 120));
		// The command sits on lines of its own, so a trailing comment cannot swallow the redirects.
		const inner = `echo $$ > ${JOB_DIR}/${id}.pid\n(\n${cmd}\n) > ${JOB_DIR}/${id}.log 2>&1\necho $? > ${JOB_DIR}/${id}.rc`;
		const script = `mkdir -p ${JOB_DIR} && setsid sh -c ${shellQuote(inner)} < /dev/null > /dev/null 2>&1 &`;
		const r = await vm.exec("sh", ["-c", script], { user: "root" });
		if (r.exitCode !== 0) throw new MachineError(500, `job did not start (exit ${r.exitCode})`);
		const job: JobInfo = { id, startedMs: Date.now(), done: false, exitCode: null };
		this.store.setMeta("jobs", JSON.stringify([...this.jobs(), job]));
		this.logger(trace).log("job.start", { job: id, checkpoint: cp.id });
		// The checkpoint above predates the process; without this one an eviction before the first periodic checkpoint loses the job.
		await this.checkpointNow(trace, "job", null);
		return job;
	}

	/** Jobs started after the restored moment never happened in this timeline. */
	private forgetJobsAfter(ms: number): void {
		const jobs = this.jobs();
		if (jobs.some((j) => j.startedMs > ms && !j.done))
			this.store.setMeta("jobs", JSON.stringify(jobs.map((j) => (j.startedMs > ms && !j.done ? { ...j, done: true, exitCode: null } : j))));
	}

	private jobs(): JobInfo[] {
		return JobsSchema.parse(JSON.parse(this.store.getMeta("jobs") ?? "[]"));
	}

	async job(trace: string, id: string): Promise<JobInfo & { log: string }> {
		const job = this.jobs().find((j) => j.id === id);
		if (!job) throw new MachineError(404, "no such job");
		const vm = await this.ensureRunning(trace);
		const r = await vm.exec("sh", ["-c", `tail -c 65536 ${JOB_DIR}/${id}.log 2>/dev/null`], { user: "root" });
		return { ...job, log: r.stdout };
	}

	private async pollJobs(trace: string): Promise<void> {
		const vm = this.vm;
		const open = this.jobs().filter((j) => !j.done);
		if (!vm || !open.length) return;
		// A job whose process is gone without an exit code (killed, out of memory) ends as lost (exit code null).
		const probe = (j: JobInfo) => `f=${JOB_DIR}/${j.id}; if [ -s $f.rc ]; then echo ${j.id} $(cat $f.rc); elif [ -s $f.pid ] && ! kill -0 $(cat $f.pid) 2>/dev/null && [ ! -s $f.rc ]; then echo ${j.id} lost; fi`;
		const r = await vm.exec("sh", ["-c", open.map(probe).join("\n")], { user: "root" });
		const codes = new Map(r.stdout.trim().split("\n").map((l) => l.split(" ") as [string, string | undefined]));
		let changed = false;
		const all = this.jobs().map((j) => {
			const rc = codes.get(j.id);
			if (j.done || rc === undefined || rc === "") return j;
			changed = true;
			const exitCode = rc === "lost" ? null : Number(rc);
			this.logger(trace).log("job.done", { job: j.id, exitCode });
			return { ...j, done: true, exitCode };
		});
		if (changed) this.store.setMeta("jobs", JSON.stringify(all));
	}

	/** Lists files that differ between two disk maps; runs only in a helper machine. */
	async diffDisks(trace: string, a: WireManifest, b: WireManifest): Promise<{ entries: DiffEntry[]; chunksChanged: number }> {
		const log = this.logger(trace);
		const ma = fromWire(a), mb = fromWire(b);
		const expires = Date.now() + HELPER_TTL_MS;
		this.store.setMeta("helper_expires", String(expires));
		await this.host.setAlarm(expires);
		this.store.putRemote(wireLocations(a));
		this.store.putRemote(wireLocations(b));
		const tpl = await dataDiskTemplate(this.host.kernel);
		const image = await this.host.image();
		const ro = (m: Manifest, name: string) => new ChunkedDisk({
			name, identity: name, size: tpl.size, chunkSize: DISK_CHUNK, template: tpl.template, store: this.store,
			chunks: this.chunks, map: new Map(m.disk.entries), gen: 0, readOnly: true,
		});
		const vm = await this.host.startKernel({
			memoryMiB: DEFAULT_MEMORY_MIB,
			cmdline: "console=hvc0 rdinit=/init kw.root=base",
			disks: [new ImageDisk(image, "image"), ro(ma, "a"), ro(mb, "b")],
		});
		try {
			// Only paths an upper layer names can differ; each is compared in the two merged views.
			const script = [
				"set -e",
				"mkdir -p /m/img /m/a /m/b /m/ra /m/rb /m/ea /m/eb",
				"mount -t erofs -o ro /dev/wda /m/img",
				"mountpoint -q /data && umount /data || true",
				"mount -t ext4 -o ro,noload /dev/wdb /m/a",
				"mount -t ext4 -o ro,noload /dev/wdc /m/b",
				"ua=/m/a/distros/alpine/upper; ub=/m/b/distros/alpine/upper",
				"[ -d $ua ] || ua=/m/ea",
				"[ -d $ub ] || ub=/m/eb",
				"mount -t overlay overlay -o ro,lowerdir=$ua:/m/img /m/ra",
				"mount -t overlay overlay -o ro,lowerdir=$ub:/m/img /m/rb",
				"{ (cd $ua && find . -mindepth 1); (cd $ub && find . -mindepth 1); } | sort -u > /m/paths",
				"while IFS= read -r p; do",
				"  a=/m/ra/${p#./}; b=/m/rb/${p#./}",
				"  if [ -e \"$a\" ] || [ -L \"$a\" ]; then ea=1; else ea=0; fi",
				"  if [ -e \"$b\" ] || [ -L \"$b\" ]; then eb=1; else eb=0; fi",
				"  if [ $ea = 1 ] && [ $eb = 0 ]; then echo \"R ${p#.}\"",
				"  elif [ $ea = 0 ] && [ $eb = 1 ]; then echo \"A ${p#.}\"",
				"  elif [ $ea = 1 ] && [ -f \"$a\" ] && [ -f \"$b\" ] && ! cmp -s \"$a\" \"$b\"; then echo \"C ${p#.}\"; fi",
				"done < /m/paths",
			].join("\n");
			const r = await vm.exec("sh", ["-c", script], { user: "root" });
			const kinds = { A: "added", R: "removed", C: "changed" } as const;
			const entries: DiffEntry[] = [];
			for (const line of r.stdout.split("\n")) {
				const k = line[0] as keyof typeof kinds | undefined;
				if (k && k in kinds && line[1] === " ") entries.push({ path: line.slice(2), change: kinds[k] });
			}
			let chunksChanged = 0;
			for (const k of new Set([...ma.disk.entries.keys(), ...mb.disk.entries.keys()])) if (ma.disk.entries.get(k) !== mb.disk.entries.get(k)) chunksChanged++;
			if (r.exitCode !== 0 || !entries.length) log.log("diff.script", { exitCode: r.exitCode, lines: r.stdout.split("\n").length }, r.exitCode ? "warn" : "info");
			log.log("diff.done", { entries: entries.length, chunksChanged });
			return { entries: entries.sort((x, y) => x.path.localeCompare(y.path)), chunksChanged };
		} finally {
			await vm.stop();
		}
	}

	/** For the admin sweep: what this object is, without waking its kernel or creating storage. */
	async adminInfo(_trace: string): Promise<{ stored: boolean; config: MachineConfig | null; helperExpiresMs: number | null }> {
		const stored = this.exists();
		const helperExpires = stored ? Number(this.store.getMeta("helper_expires") ?? "0") : 0;
		return { stored, config: this.configOrNull(), helperExpiresMs: helperExpires || null };
	}

	async unpin(trace: string, ref: string): Promise<void> {
		if (!this.configOrNull()) return;
		this.store.removePins(ref);
		this.logger(trace).log("checkpoint.unpin", { ref: ref.split(":")[0] ?? "" });
	}

	async destroy(trace: string): Promise<void> {
		const cfg = this.config();
		this.logger(trace).log("machine.delete", { kind: cfg.kind });
		await this.host.deleteRecord(`transfers/${cfg.id}.json`);
		await this.wipe(trace);
	}

	/** Deletes everything this object stored and drops it (helpers after a diff). */
	async wipe(_trace: string): Promise<void> {
		await this.host.deleteAlarm();
		await this.host.deleteAll();
		await this.host.reset("wiped");
	}

	/** Opens a login shell on its own pty for a terminal socket (the host turns its transport into one). */
	async terminal(trace: string, socket: TerminalSocket, size: { cols: number; rows: number }): Promise<void> {
		this.touch();
		const vm = await this.ensureRunning(trace);
		await attachTerminal(vm, socket, {
			...size,
			onInput: () => {
				this.touch();
				this.promptDirty = true;
			},
		});
		this.logger(trace).log("terminal.open", {});
	}

	/** One housekeeping tick; the host calls it when the alarm fires (`retryCount`: retries of this alarm so far). */
	async alarm(retryCount = 0): Promise<void> {
		const trace = `alarm-${Date.now().toString(36)}`;
		if (!this.exists()) return;
		const cfg = this.configOrNull();
		if (!cfg) {
			const helperExpires = Number(this.store.getMeta("helper_expires") ?? "0");
			if (helperExpires && Date.now() >= helperExpires) await this.wipe(trace);
			return;
		}
		const log = this.logger(trace);
		const now = Date.now();
		if (cfg.expiresMs && now >= cfg.expiresMs) {
			log.log("machine.expired", { kind: cfg.kind, retry: retryCount });
			await this.destroy(trace);
			return;
		}
		if (this.store.getMeta("state") !== "running") return;
		// Re-arm first: an alarm that throws or is cut off must not end the chain.
		await this.host.setAlarm(now + TICK_MS);
		if (!this.vm) {
			log.log("machine.resume", { retry: retryCount });
			await this.ensureRunning(trace);
			return;
		}
		await this.pollJobs(trace).catch((e: unknown) => log.log("job.poll_failed", { error: String(e) }, "warn"));
		const busy = this.jobs().some((j) => !j.done);
		const idle = !busy && now - this.lastActivityMs > cfg.idleMs;
		// A failed tick is logged, not thrown: the next tick retries, and a thrown alarm would back off instead.
		let sleep = false;
		try {
			if (this.store.getMeta("hydrate")) await this.hydrateStep(trace);
			if (idle) {
				await this.checkpointNow(trace, "idle", null);
				this.store.setMeta("state", "sleeping");
				await this.host.deleteAlarm();
				log.log("machine.sleep", { idleMs: now - this.lastActivityMs });
				sleep = true;
				return;
			}
			if (now - this.lastCheckpointMs >= this.checkpointInterval(cfg, busy, now) && this.changedSinceCheckpoint(busy))
				await this.checkpointNow(trace, busy ? "job" : "periodic", null);
			if (now - this.lastGcMs >= GC_EVERY_MS) await this.runGc(trace);
		} catch (e) {
			log.log("tick.failed", { error: String(e) }, "warn");
		} finally {
			if (sleep) await this.host.reset("idle");
		}
	}

	/**
	 * A quiet guest is not checkpointed again: no user activity, no disk
	 * change and no CPU-bound work (the kernel yields only while it computes;
	 * an idle guest yields 0 times in 10 s, a busy loop ~450, measured
	 * 2026-12-02). Its memory is captured by the idle checkpoint before sleep.
	 */
	private changedSinceCheckpoint(busy: boolean): boolean {
		const s = this.sinceCheckpoint;
		const yields = this.vm?.stats().yields ?? s.yields;
		return busy || s.touched || s.flushes > 0 || yields - s.yields > QUIET_YIELDS;
	}

	/** The base interval while a user or a job is active, four times it for background work alone. */
	private checkpointInterval(cfg: MachineConfig, busy: boolean, now: number): number {
		return busy || now - this.lastActivityMs < USER_ACTIVE_MS ? cfg.checkpointIntervalMs : cfg.checkpointIntervalMs * 4;
	}

	/** Copies a branch's remaining disk chunks from the shared tier, a slice per tick. */
	private async hydrateStep(trace: string): Promise<void> {
		const id = this.store.getMeta("hydrate");
		if (!id || this.hydrating) return;
		this.hydrating = true;
		try {
			const m = this.store.getManifest(id);
			const missing = m ? [...manifestHashes(m)].filter((h) => !this.store.getChunk(h)) : [];
			await this.chunks.hydrate(missing.slice(0, 256));
			if (missing.length <= 256) {
				this.store.setMeta("hydrate", "");
				await this.host.deleteRecord(`transfers/${this.config().id}.json`);
				this.store.removePins("origin");
				this.logger(trace).log("machine.hydrated", { checkpoint: id });
			}
		} finally {
			this.hydrating = false;
		}
	}

	private gc(trace: string): void {
		const protect = [this.head(), this.store.getMeta("restore_target")].filter((x): x is string => !!x);
		const r = collect(this.store, DEFAULT_RETENTION, Date.now(), new Set(protect));
		this.lastGcMs = Date.now();
		this.logger(trace).log("gc.run", { ...r });
	}

	/** Retention + GC on demand (also hourly while running). */
	async runGc(trace: string): Promise<void> {
		await this.queue.run(() => this.gc(trace));
	}
}

const DISK_OPS = new Set(["read", "write", "discard", "flush"]);

/** The kernel turns a disk error into EIO without telling the host; this reports each one first. */
function watchFailures(disk: ChunkedDisk, onError: (e: unknown) => void): ChunkedDisk {
	return new Proxy(disk, {
		get(target, prop) {
			const v: unknown = Reflect.get(target, prop, target);
			if (typeof v !== "function" || typeof prop !== "string" || !DISK_OPS.has(prop)) return v;
			return (...args: unknown[]) => {
				try {
					const r: unknown = v.apply(target, args);
					return r instanceof Promise ? r.catch((e: unknown) => {
						onError(e);
						throw e;
					}) : r;
				} catch (e) {
					onError(e);
					throw e;
				}
			};
		},
	});
}

/** Workers RPC keeps only an error's message, so the HTTP status rides in it: "[404] no such machine". */
export class MachineError extends Error {
	constructor(readonly status: number, message: string) {
		super(`[${status}] ${message}`);
	}
}

export const DEFAULT_MACHINE = { memoryMiB: DEFAULT_MEMORY_MIB, ...DEFAULTS };
