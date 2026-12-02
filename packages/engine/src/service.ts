import type { Logger } from "@backspin/core/log";
import type { ManifestSummary, WireManifest } from "@backspin/core/manifest";
import type { Directory } from "./directory.ts";
import { DEFAULT_MACHINE, HELPER_TTL_MS, type DiffEntry, type ExecRequest, type ExecResponse, type JobInfo, type MachineConfig, type MachineInfo } from "./machine.ts";
import { randomId, type KeyEntry, type KeyGrant, type MachineEntry, type ShareEntry } from "./project.ts";
import { ShareRecordSchema, type ShareRecord } from "./records.ts";

const FORK_TTL_MS = 30 * 60_000;
const MIN_FORK_TTL_MS = 60_000;

function newMachineId(): string {
	return `m${randomId(6)}`;
}

export class ApiError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

/** RPC errors keep only their message; MachineError puts "[status]" in front. */
export function asApiError(e: unknown): ApiError {
	if (e instanceof ApiError) return e;
	const msg = e instanceof Error ? e.message : String(e);
	const m = /^\[(\d{3})\] (.*)$/s.exec(msg);
	if (m) return new ApiError(Number(m[1]), m[2] ?? "");
	if (isResetError(e)) return new ApiError(503, `the machine was reset during this call (${msg}); what it did since its latest checkpoint is gone, and the next call resumes from there`);
	return new ApiError(500, msg);
}

/** The object was reset under the call (an out-of-memory isolate, a deploy): a read can safely run once more. */
export function isResetError(e: unknown): boolean {
	return /exceeded its memory limit|reset because|was reset|disk failed|Network connection lost/i.test(e instanceof Error ? e.message : String(e));
}

export interface Target {
	checkpoint?: string;
	/** Epoch ms: the newest checkpoint at or before it. */
	atMs?: number;
}


/** Everything the REST API and the MCP tools do, for one authenticated project. */
export class Service {
	constructor(
		readonly dir: Directory,
		readonly project: string,
		readonly trace: string,
		readonly log: Logger,
		/** What the calling key may touch; the Worker's own calls (cron, admin) have the whole project. */
		readonly grant: KeyGrant = { id: "internal", machines: null },
	) {}

	private allows(machine: string): boolean {
		return !this.grant.machines || this.grant.machines.includes(machine);
	}

	/** Creating machines and managing keys need a key for the whole project. */
	private requireFullKey(): void {
		if (this.grant.machines) throw new ApiError(403, "this key is limited to some machines");
	}

	private projectStub() {
		return this.dir.project(this.project);
	}

	machine(id: string) {
		return this.dir.machine(`${this.project}/${id}`);
	}

	private async owned(id: string) {
		if (!/^m[0-9a-f]{12}$/.test(id) || !this.allows(id) || !(await this.projectStub().hasMachine(id))) throw new ApiError(404, "no such machine");
		return this.machine(id);
	}

	private async exported(id: string, checkpoint: string, opts: { pinRef?: string; diskOnly?: boolean }): Promise<WireManifest> {
		return this.call(() => this.machine(id).exportCheckpoint(this.trace, checkpoint, opts));
	}

	private async call<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (e) {
			throw asApiError(e);
		}
	}

	/** For calls that change nothing: one retry after a reset, which resumes the machine from its latest checkpoint. */
	private async read<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (e) {
			if (!isResetError(e)) throw asApiError(e);
			this.log.log("request.retry_after_reset", { error: asApiError(e).message }, "warn");
			return this.call(fn);
		}
	}

	async createMachine(opts: { id?: string; name?: string; memoryMiB?: number; from?: { machine: string; manifest: WireManifest } } = {}): Promise<MachineInfo> {
		this.requireFullKey();
		const id = opts.id ?? newMachineId();
		const memoryMiB = opts.memoryMiB ?? DEFAULT_MACHINE.memoryMiB;
		// The kernel needs 46 MiB for its initrd at boot.
		if (!Number.isInteger(memoryMiB) || memoryMiB < 48 || memoryMiB > 96) throw new ApiError(400, "memoryMiB must be 48-96");
		const name = (opts.name ?? id).slice(0, 64);
		const cfg: MachineConfig = {
			id, project: this.project, name, kind: "machine", memoryMiB: opts.from ? opts.from.manifest.memory.bytes / 1048576 : memoryMiB,
			createdMs: Date.now(), expiresMs: null, checkpointIntervalMs: DEFAULT_MACHINE.checkpointIntervalMs, idleMs: DEFAULT_MACHINE.idleMs,
		};
		const entry: MachineEntry = { id, name, createdMs: cfg.createdMs, parentMachine: opts.from?.machine ?? null, parentCheckpoint: opts.from?.manifest.id ?? null };
		await this.projectStub().addMachine(entry);
		return this.call(() => this.machine(id).init(this.trace, cfg, opts.from?.manifest));
	}

	async listMachines(): Promise<MachineEntry[]> {
		return (await this.projectStub().listMachines()).filter((m) => this.allows(m.id));
	}

	async info(id: string): Promise<MachineInfo> {
		await this.owned(id);
		return this.read(() => this.machine(id).info(this.trace));
	}

	async wake(id: string): Promise<MachineInfo> {
		await this.owned(id);
		return this.read(() => this.machine(id).wake(this.trace));
	}

	async deleteMachine(id: string): Promise<void> {
		const m = await this.owned(id);
		const entry = await this.projectStub().getMachine(id);
		await m.destroy(this.trace).catch(() => {});
		await this.projectStub().removeMachine(id);
		// The branch point on the parent was pinned for this machine only.
		if (entry?.parentMachine) await this.machine(entry.parentMachine).unpin(this.trace, `branch:${id}`).catch(() => {});
	}

	async exec(id: string, req: ExecRequest): Promise<ExecResponse> {
		if (typeof req.cmd !== "string" || !req.cmd) throw new ApiError(400, "cmd is required");
		const m = await this.owned(id);
		return this.call(() => m.exec(this.trace, req));
	}

	async checkpoint(id: string, label: string | null = null, analyze = false): Promise<ManifestSummary & { churn?: Record<string, number> }> {
		const m = await this.owned(id);
		// A label from a user marks a moment worth keeping past retention.
		return this.call(() => m.checkpoint(this.trace, { label, analyze, keep: !!label }));
	}

	async timeline(id: string): Promise<Array<ManifestSummary & { resumable: boolean }>> {
		await this.owned(id);
		return this.read(() => this.machine(id).timeline(this.trace));
	}

	/** Restores the machine in place to a checkpoint or a moment; returns once it runs again. */
	async rewind(id: string, target: Target): Promise<{ checkpoint: ManifestSummary; machine: MachineInfo }> {
		const m = await this.owned(id);
		const cp = await this.call(async () => m.resolve(this.trace, target));
		// rewind() resets the object once the target is durable, so its call always fails; wake() restores.
		await m.rewind(this.trace, cp.id).catch(() => {});
		const machine = await this.wakeFresh(id);
		return { checkpoint: cp, machine };
	}

	/** Forces the object to drop its kernel (as an eviction would) and resume from its latest checkpoint. */
	async restart(id: string): Promise<MachineInfo> {
		await this.owned(id);
		return this.restartAndWake(id);
	}

	private async restartAndWake(id: string): Promise<MachineInfo> {
		await this.machine(id).restart(this.trace, "api").catch(() => {});
		return this.wakeFresh(id);
	}

	private async wakeFresh(id: string): Promise<MachineInfo> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.machine(id).wake(this.trace);
			} catch (e) {
				if (attempt >= 3) throw asApiError(e);
				await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
			}
		}
	}

	private async resolveOrCheckpoint(id: string, target: Target, label: string): Promise<ManifestSummary> {
		const m = await this.owned(id);
		if (target.checkpoint || target.atMs !== undefined) return this.call(async () => m.resolve(this.trace, target));
		return this.call(() => m.checkpoint(this.trace, { label }));
	}

	/** A new machine from a checkpoint or moment (default: now); the original keeps running. */
	async branch(id: string, target: Target, name?: string): Promise<MachineInfo> {
		// Checked before anything is pinned or published: a refused branch must leave nothing behind.
		this.requireFullKey();
		const cp = await this.resolveOrCheckpoint(id, target, "branch point");
		const branchId = newMachineId();
		const manifest = await this.exported(id, cp.id, { pinRef: `branch:${branchId}` });
		const info = await this.createMachine({ id: branchId, name: name ?? `${id}-branch`, from: { machine: id, manifest } });
		this.log.log("machine.branch", { machine: id, checkpoint: cp.id, branch: info.id });
		return info;
	}

	/** Files that differ between two moments ("to" defaults to now), worked out by a helper machine. */
	async diff(id: string, from: Target, to: Target): Promise<{ from: string; to: string; entries: DiffEntry[]; chunksChanged: number }> {
		const a = await this.resolveOrCheckpoint(id, from, "diff");
		const b = await this.resolveOrCheckpoint(id, to, "diff");
		const helperId = `h${randomId(8)}`;
		const pinRef = `diff:${helperId}`;
		const helper = this.dir.machine(`helper/${helperId}`);
		try {
			const [ma, mb] = await Promise.all([this.exported(id, a.id, { diskOnly: true, pinRef }), this.exported(id, b.id, { diskOnly: true, pinRef })]);
			// The record names the source too, so the hourly sweep can release the pins of a diff that never finished.
			await this.dir.records.put(`transfers/${helperId}.json`, { id: helperId, project: this.project, machine: id, a: ma, b: mb, expiresMs: Date.now() + HELPER_TTL_MS });
			const r = await this.call(() => helper.diffDisks(this.trace, ma, mb));
			return { from: a.id, to: b.id, ...r };
		} finally {
			await this.dir.records.delete(`transfers/${helperId}.json`);
			await helper.wipe(this.trace).catch(() => {});
			await this.machine(id).unpin(this.trace, pinRef).catch(() => {});
		}
	}

	/** Pins a moment and publishes it; anyone with the link gets their own short-lived fork. */
	async share(id: string, target: Target, ttlMs: number | null): Promise<ShareEntry> {
		const cp = await this.resolveOrCheckpoint(id, target, "shared");
		const shareId = randomId(16);
		const entry: ShareEntry = { id: shareId, machine: id, checkpoint: cp.id, createdMs: Date.now(), expiresMs: ttlMs ? Date.now() + ttlMs : null };
		try {
			const manifest = await this.exported(id, cp.id, { pinRef: `share:${shareId}` });
			const record: ShareRecord = { ...entry, project: this.project, manifest };
			await this.dir.records.put(`shares/${entry.id}.json`, record);
			await this.projectStub().addShare(entry);
		} catch (e) {
			await this.dir.records.delete(`shares/${shareId}.json`).catch(() => {});
			await this.machine(id).unpin(this.trace, `share:${shareId}`).catch(() => {});
			throw e;
		}
		this.log.log("share.create", { machine: id, checkpoint: cp.id, share: entry.id.slice(0, 6) });
		return entry;
	}

	async listShares(): Promise<ShareEntry[]> {
		return (await this.projectStub().listShares()).filter((s) => this.allows(s.machine));
	}

	async listKeys(): Promise<KeyEntry[]> {
		this.requireFullKey();
		return this.projectStub().listKeys();
	}

	/** `machines` limits the key to those machines of this project (they must exist). */
	async createKey(label: string | null, machines: string[] | null): Promise<{ id: string; key: string }> {
		this.requireFullKey();
		if (machines) {
			if (!machines.length || machines.length > 100) throw new ApiError(400, "machines: 1-100 machine ids");
			for (const m of machines) if (!/^m[0-9a-f]{12}$/.test(m) || !(await this.projectStub().hasMachine(m))) throw new ApiError(400, `no such machine ${m}`);
		}
		return this.projectStub().createKey(this.trace, this.project, label, machines);
	}

	async rotateKey(id: string): Promise<{ id: string; key: string }> {
		this.requireFullKey();
		const r = await this.projectStub().rotateKey(this.trace, this.project, id);
		if (!r) throw new ApiError(404, "no such key");
		return r;
	}

	async revokeKey(id: string): Promise<void> {
		this.requireFullKey();
		if (!(await this.projectStub().revokeKey(this.trace, this.project, id))) throw new ApiError(404, "no such key");
	}

	async revokeShare(shareId: string): Promise<void> {
		const entry = /^[0-9a-f]{32}$/.test(shareId) ? await this.projectStub().getShare(shareId) : null;
		if (!entry || !this.allows(entry.machine)) throw new ApiError(404, "no such share");
		await this.dir.records.delete(`shares/${shareId}.json`);
		await this.projectStub().removeShare(shareId);
		await this.machine(entry.machine).unpin(this.trace, `share:${shareId}`).catch(() => {});
		this.log.log("share.revoke", { share: shareId.slice(0, 6) });
	}

	async startJob(id: string, cmd: string): Promise<JobInfo> {
		if (typeof cmd !== "string" || !cmd) throw new ApiError(400, "cmd is required");
		const m = await this.owned(id);
		return this.call(() => m.startJob(this.trace, cmd));
	}

	async job(id: string, job: string): Promise<JobInfo & { log: string }> {
		await this.owned(id);
		return this.read(() => this.machine(id).job(this.trace, job));
	}

	async gc(id: string): Promise<MachineInfo> {
		const m = await this.owned(id);
		await this.call(() => m.runGc(this.trace));
		return this.call(() => m.info(this.trace));
	}

	async httpPort(id: string, port: number, path: string, req: Request): Promise<Response> {
		const m = await this.owned(id);
		return this.call(() => m.httpPort(this.trace, port, path, req));
	}

	/** Checks the key may use the machine; the host then opens the terminal (its transport differs). */
	async terminalTarget(id: string): Promise<string> {
		await this.owned(id);
		return `${this.project}/${id}`;
	}
}

/** Opens a fork of a shared moment: a fresh machine that expires, never touching the original. */
export async function openShareFork(dir: Directory, trace: string, shareId: string, ttlMs = FORK_TTL_MS): Promise<{ fork: string; expiresMs: number }> {
	const record = await readShare(dir, shareId);
	ttlMs = Math.round(Math.min(FORK_TTL_MS, Math.max(MIN_FORK_TTL_MS, ttlMs)));
	const fork = randomId(12);
	const cfg: MachineConfig = {
		id: `f${fork}`, project: record.project, name: `share ${shareId.slice(0, 6)}`, kind: "fork",
		memoryMiB: record.manifest.memory.bytes / 1048576, createdMs: Date.now(), expiresMs: Date.now() + ttlMs,
		checkpointIntervalMs: 3_600_000, idleMs: ttlMs,
	};
	const stub = dir.machine(`share/${shareId}/${fork}`);
	try {
		await stub.init(trace, cfg, record.manifest);
	} catch (e) {
		// A fork that never booted has no alarm to expire it.
		await stub.wipe(trace).catch(() => {});
		throw asApiError(e);
	}
	return { fork, expiresMs: cfg.expiresMs ?? 0 };
}

export async function readShare(dir: Directory, shareId: string): Promise<ShareRecord> {
	if (!/^[0-9a-f]{32}$/.test(shareId)) throw new ApiError(404, "no such share");
	const o = await dir.records.get(`shares/${shareId}.json`);
	if (o === null || o === undefined) throw new ApiError(404, "no such share");
	const parsed = ShareRecordSchema.safeParse(o);
	if (!parsed.success) throw new ApiError(500, "share record is damaged");
	const record = parsed.data;
	if (record.expiresMs && Date.now() > record.expiresMs) throw new ApiError(410, "share expired");
	return record;
}

/** The machine name of a share's fork. */
export function forkName(shareId: string, fork: string): string {
	if (!/^[0-9a-f]{24}$/.test(fork)) throw new ApiError(404, "no such fork");
	return `share/${shareId}/${fork}`;
}
