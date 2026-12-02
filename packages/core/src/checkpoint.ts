import { hashChunk, isZero } from "./hash.ts";
import type { MachineStore } from "./machine-store.ts";
import { ZERO_HASH, decodeHost, encodeHost, newCheckpointId, type CheckpointReason, type Manifest } from "./manifest.ts";

const PAGE = 4096;

/**
 * What unkernel's snapshot({ liveMemory }) hands its commit callback: the
 * live memory (valid only until commit returns) plus the host values.
 */
export interface LiveSnapshot {
	memory: Uint8Array;
	/** One bit per 4 KiB page the kernel reported free (their content is irrelevant). */
	freePages?: Uint8Array | null;
	monotonicMs: number;
	[key: string]: unknown;
}

export interface DiskState {
	size: number;
	chunkSize: number;
	gen: number;
	map: ReadonlyMap<number, string>;
}

export interface CaptureOptions {
	reason: CheckpointReason;
	label?: string | null;
	parent: string | null;
	chunkSize: number;
	/** Guest monotonic clock at boot; uptime is measured from it. */
	monoOriginMs: number;
	nowMs?: number;
	/** Chunk bytes the store wrote since the previous checkpoint (disk flushes in between). */
	diskBytesSince?: number;
	diskChunksSince?: number;
	/** unkernel's commit signal: once it aborts the guest runs on, so the memory is no longer the snapshot's. */
	signal?: AbortSignal;
	pinned?: boolean;
	/** The kernel build taking it (recorded so a later upgrade can tell what still resumes). */
	kernel: string;
}

function hasFreePage(free: Uint8Array, firstPage: number, pages: number): boolean {
	for (let p = firstPage; p < firstPage + pages; p++) if ((free[p >> 3] ?? 0) & (1 << (p & 7))) return true;
	return false;
}

/**
 * Splits memory into fixed chunks, hashes each, and stores only chunks the
 * machine does not have yet. Free pages are zeroed first so they dedupe.
 */
async function storeMemory(store: MachineStore, mem: Uint8Array, free: Uint8Array | null | undefined, chunkSize: number) {
	const hashes: string[] = [];
	let newChunks = 0, newBytes = 0, usedChunks = 0;
	const scratch = new Uint8Array(chunkSize);
	const pagesPerChunk = chunkSize / PAGE;
	for (let off = 0, i = 0; off < mem.byteLength; off += chunkSize, i++) {
		let view = mem.subarray(off, off + chunkSize);
		if (free && hasFreePage(free, i * pagesPerChunk, pagesPerChunk)) {
			scratch.set(view);
			for (let p = 0; p < pagesPerChunk; p++) {
				const page = i * pagesPerChunk + p;
				if ((free[page >> 3] ?? 0) & (1 << (page & 7))) scratch.fill(0, p * PAGE, (p + 1) * PAGE);
			}
			view = scratch;
		}
		if (isZero(view)) {
			hashes.push(ZERO_HASH);
			continue;
		}
		usedChunks++;
		const h = await hashChunk(view);
		hashes.push(h);
		if (store.putChunk(h, view.slice())) {
			newChunks++;
			newBytes += chunkSize;
		}
	}
	return { hashes, newChunks, newBytes, usedChunks };
}

export async function captureCheckpoint(store: MachineStore, snap: LiveSnapshot, disk: DiskState, opts: CaptureOptions): Promise<Manifest> {
	const nowMs = opts.nowMs ?? Date.now();
	const { memory, freePages: _free, ...host } = snap;
	const mem = await storeMemory(store, memory, snap.freePages, opts.chunkSize);
	let diskUsed = 0;
	for (const h of disk.map.values()) if (h !== ZERO_HASH) diskUsed++;
	const m: Manifest = {
		id: newCheckpointId(nowMs),
		parent: opts.parent,
		createdMs: nowMs,
		uptimeMs: Math.max(0, Math.round(snap.monotonicMs - opts.monoOriginMs)),
		reason: opts.reason,
		label: opts.label ?? null,
		memory: { bytes: memory.byteLength, chunkSize: opts.chunkSize, hashes: mem.hashes },
		disk: { size: disk.size, chunkSize: disk.chunkSize, gen: disk.gen, entries: new Map(disk.map) },
		host: encodeHost(host),
		kernel: opts.kernel,
		bytesNew: mem.newBytes + (opts.diskBytesSince ?? 0),
		chunksNew: mem.newChunks + (opts.diskChunksSince ?? 0),
		bytesTotal: mem.usedChunks * opts.chunkSize + diskUsed * disk.chunkSize,
		chunksTotal: mem.usedChunks + diskUsed,
		pinned: !!opts.pinned,
	};
	opts.signal?.throwIfAborted();
	store.putManifest(m);
	return m;
}

/** A snapshot unkernel can restore without a full-size copy of memory on the host (patched SDK). */
export interface RestorableSnapshot {
	memory: Uint8Array;
	memoryBytes: number;
	fillMemory(dst: Uint8Array): void;
	[key: string]: unknown;
}

/** Every memory chunk must already be local (ChunkSource.hydrate) since unkernel fills memory synchronously. */
export function restorableSnapshot(store: MachineStore, m: Manifest): RestorableSnapshot {
	const host = decodeHost<Record<string, unknown>>(m.host);
	const cs = m.memory.chunkSize;
	return {
		...host,
		memory: new Uint8Array(0),
		memoryBytes: m.memory.bytes,
		fillMemory(dst: Uint8Array) {
			m.memory.hashes.forEach((h, i) => {
				const region = dst.subarray(i * cs, (i + 1) * cs);
				if (h === ZERO_HASH) {
					if (!isZero(region)) region.fill(0);
					return;
				}
				const data = store.getChunk(h);
				if (!data) throw new Error(`restore ${m.id}: memory chunk ${h} is not local`);
				region.set(data);
			});
		},
	};
}
