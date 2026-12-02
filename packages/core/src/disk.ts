import type { ChunkSource } from "./chunks.ts";
import { hashChunk, isZero } from "./hash.ts";
import type { MachineStore } from "./machine-store.ts";
import { ZERO_HASH } from "./manifest.ts";

const F_RO = 1, F_FLUSH = 2, F_DISCARD = 4;

/** What unkernel's kwblk host needs from a disk (its BlockDevice, structurally). */
export interface DiskSnapshotState {
	name: string;
	identity: string;
	gen: number;
}

/** Template content of one chunk, or null where the template is all zeros. */
export type DiskTemplate = (chunk: number) => Uint8Array | null;

export function sparseTemplate(blocks: ReadonlyMap<number, Uint8Array>, blockSize: number, chunkSize: number): DiskTemplate {
	const perChunk = chunkSize / blockSize;
	const byChunk = new Map<number, number[]>();
	for (const b of blocks.keys()) {
		const c = Math.floor(b / perChunk);
		const list = byChunk.get(c);
		if (list) list.push(b);
		else byChunk.set(c, [b]);
	}
	return (chunk) => {
		const list = byChunk.get(chunk);
		if (!list) return null;
		const out = new Uint8Array(chunkSize);
		for (const b of list) out.set(blocks.get(b) as Uint8Array, (b - chunk * perChunk) * blockSize);
		return out;
	};
}

export interface ChunkedDiskOptions {
	name: string;
	identity: string;
	size: number;
	chunkSize: number;
	template: DiskTemplate;
	store: MachineStore;
	chunks: ChunkSource;
	/** Chunk map to start from (the live head, or a checkpoint's). */
	map: Map<number, string>;
	gen: number;
	readOnly?: boolean;
	onFlush?: (stats: { chunks: number; newChunks: number; bytes: number; ms: number }) => void;
}

/**
 * The machine's data disk: fixed-size chunks addressed by content. Writes
 * collect in memory until the guest flushes; a flush hashes the dirty
 * chunks, stores the new ones and updates the persisted chunk map, so the
 * map at any flush (or snapshot seal) is a complete, immutable disk image.
 */
export class ChunkedDisk {
	readonly size: number;
	readonly flags: number;
	readonly readOnly: boolean;
	readonly persistent = true;
	readonly chunkSize: number;
	gen: number;
	flushSeq = 0;
	private flushedSeq = 0;
	private genFresh = false;
	readonly map: Map<number, string>;
	private dirty = new Map<number, Uint8Array>();
	/** Shared, never written: a discarded chunk in `dirty` without allocating it. */
	private readonly zeroChunk: Uint8Array;
	private inflight = new Map<number, Uint8Array>();
	private chain: Promise<void> = Promise.resolve();
	private waiters: Array<{ after: number; resolve: () => void }> = [];
	saving: Promise<void> | null = null;

	constructor(private readonly opts: ChunkedDiskOptions) {
		if (opts.size % opts.chunkSize) throw new Error("disk size must be a multiple of the chunk size");
		this.size = opts.size;
		this.chunkSize = opts.chunkSize;
		this.map = opts.map;
		this.gen = opts.gen;
		this.readOnly = !!opts.readOnly;
		this.flags = this.readOnly ? F_RO : F_FLUSH | F_DISCARD;
		this.zeroChunk = new Uint8Array(opts.chunkSize);
	}

	/** Current content of one chunk; a promise only when it must come from the shared tier. */
	private chunk(idx: number): Uint8Array | Promise<Uint8Array> {
		const d = this.dirty.get(idx) ?? this.inflight.get(idx);
		if (d) return d;
		const h = this.map.get(idx);
		if (h === undefined) return this.opts.template(idx) ?? new Uint8Array(this.chunkSize);
		if (h === ZERO_HASH) return new Uint8Array(this.chunkSize);
		return this.opts.chunks.get(h);
	}

	private forChunks(off: number, len: number, fn: (idx: number, data: Uint8Array, from: number, to: number, pos: number) => void): void | Promise<void> {
		const cs = this.chunkSize;
		const parts: Array<{ idx: number; from: number; to: number; pos: number; data: Uint8Array | Promise<Uint8Array> }> = [];
		for (let pos = 0; pos < len;) {
			const abs = off + pos;
			const idx = Math.floor(abs / cs);
			const from = abs - idx * cs;
			const to = Math.min(cs, from + (len - pos));
			parts.push({ idx, from, to, pos, data: this.chunk(idx) });
			pos += to - from;
		}
		if (parts.every((p) => p.data instanceof Uint8Array)) {
			for (const p of parts) fn(p.idx, p.data as Uint8Array, p.from, p.to, p.pos);
			return;
		}
		return Promise.all(parts.map((p) => p.data)).then((datas) => {
			parts.forEach((p, i) => fn(p.idx, datas[i] as Uint8Array, p.from, p.to, p.pos));
		});
	}

	read(off: number, views: Uint8Array[]): void | Promise<void> {
		const len = views.reduce((n, v) => n + v.length, 0);
		const out = views.length === 1 ? (views[0] as Uint8Array) : new Uint8Array(len);
		const done = () => {
			if (views.length === 1) return;
			let p = 0;
			for (const v of views) {
				v.set(out.subarray(p, p + v.length));
				p += v.length;
			}
		};
		const r = this.forChunks(off, len, (_i, data, from, to, pos) => out.set(data.subarray(from, to), pos));
		return r instanceof Promise ? r.then(done) : done();
	}

	write(off: number, views: Uint8Array[]): void | Promise<void> {
		if (this.readOnly) throw new Error("read-only disk");
		this.freshGen();
		const len = views.reduce((n, v) => n + v.length, 0);
		const src = new Uint8Array(len);
		let p = 0;
		for (const v of views) {
			src.set(v, p);
			p += v.length;
		}
		const mapped = new Map<number, string | undefined>();
		for (let i = Math.floor(off / this.chunkSize); i * this.chunkSize < off + len; i++) mapped.set(i, this.map.get(i));
		return this.forChunks(off, len, (idx, fetched, from, to, pos) => {
			let mine = this.dirty.get(idx);
			if (!mine || mine === this.zeroChunk) {
				// The fetch may have waited on the shared tier while other writes landed and flushed.
				const base = mine ?? this.inflight.get(idx) ?? (this.map.get(idx) === mapped.get(idx) ? fetched : this.chunk(idx));
				if (!(base instanceof Uint8Array)) throw new Error(`chunk ${idx} changed while it was being read`);
				mine = new Uint8Array(this.chunkSize);
				mine.set(base);
				this.dirty.set(idx, mine);
			}
			mine.set(src.subarray(pos, pos + (to - from)), from);
		});
	}

	/** Whole chunks become zero without allocating them; partial ones are written with zeros. */
	discard(off: number, len: number): void | Promise<void> {
		if (this.readOnly) throw new Error("read-only disk");
		const cs = this.chunkSize;
		const first = Math.ceil(off / cs), last = Math.floor((off + len) / cs);
		if (last <= first) return this.write(off, [new Uint8Array(len)]);
		this.freshGen();
		for (let i = first; i < last; i++) this.dirty.set(i, this.zeroChunk);
		const head = first * cs - off, tail = off + len - last * cs;
		const parts: Array<void | Promise<void>> = [];
		if (head > 0) parts.push(this.write(off, [new Uint8Array(head)]));
		if (tail > 0) parts.push(this.write(last * cs, [new Uint8Array(tail)]));
		if (parts.some((x) => x instanceof Promise)) return Promise.all(parts).then(() => {});
	}

	flush(): Promise<void> {
		const seq = ++this.flushSeq;
		const batch = this.dirty;
		this.dirty = new Map();
		for (const [k, v] of batch) this.inflight.set(k, v);
		const p = this.chain.then(() => this.persist(batch, seq)).catch((e: unknown) => {
			// Not saved: put the chunks back so the next flush retries them.
			for (const [idx, data] of batch) {
				if (this.inflight.get(idx) !== data) continue;
				this.inflight.delete(idx);
				if (!this.dirty.has(idx)) this.dirty.set(idx, data);
			}
			throw e;
		});
		// One failed save must not fail every later flush.
		this.chain = p.catch(() => {});
		this.saving = p;
		const clear = () => {
			if (this.saving === p) this.saving = null;
		};
		p.then(clear, clear);
		return p;
	}

	whenFlushed(after: number): Promise<void> {
		if (this.flushedSeq > after) return Promise.resolve();
		return new Promise((resolve) => this.waiters.push({ after, resolve }));
	}

	snapshotState(): DiskSnapshotState {
		return { name: this.opts.name, identity: this.opts.identity, gen: this.gen };
	}

	/** At unkernel's consistent point: make the content durable; the next write starts a new generation. */
	snapshotSeal(): { state: DiskSnapshotState; done: Promise<void> } {
		const state = this.snapshotState();
		const done = this.readOnly ? Promise.resolve() : this.flush();
		this.genFresh = false;
		return { state, done };
	}

	private freshGen(): void {
		if (this.genFresh) return;
		this.gen = this.opts.store.nextGen(this.gen);
		this.genFresh = true;
	}

	private async persist(batch: Map<number, Uint8Array>, seq: number): Promise<void> {
		const t0 = Date.now();
		const hashed: Array<[number, string, Uint8Array]> = [];
		for (const [idx, data] of batch) hashed.push([idx, data === this.zeroChunk || isZero(data) ? ZERO_HASH : await hashChunk(data), data]);
		let newChunks = 0, bytes = 0;
		const store = this.opts.store;
		store.transaction(() => {
			const changes = new Map<number, string>();
			for (const [idx, h, data] of hashed) {
				if (h !== ZERO_HASH && store.putChunk(h, data)) {
					newChunks++;
					bytes += data.byteLength;
				}
				changes.set(idx, h);
			}
			store.writeHead(changes);
			store.setMeta("disk_gen", String(this.gen));
			for (const [idx, h] of changes) this.map.set(idx, h);
		});
		for (const [idx, data] of batch) if (this.inflight.get(idx) === data) this.inflight.delete(idx);
		this.flushedSeq = seq;
		this.waiters = this.waiters.filter((w) => (w.after < seq ? (w.resolve(), false) : true));
		this.opts.onFlush?.({ chunks: batch.size, newChunks, bytes, ms: Date.now() - t0 });
	}
}
