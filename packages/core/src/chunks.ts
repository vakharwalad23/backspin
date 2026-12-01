import { hashChunk } from "./hash.ts";
import type { MachineStore } from "./machine-store.ts";
import type { ChunkLocation, PackStore } from "./storage.ts";

export const PACK_BYTES = 8 << 20;

/**
 * Chunk reads for one machine: its own SQLite first, then the shared tier
 * (a branch or fork pulls what it lacks and keeps a local copy).
 */
export class ChunkSource {
	private readonly pulling = new Map<string, Promise<Uint8Array>>();

	constructor(
		private readonly store: MachineStore,
		private readonly packs: PackStore | null = null,
	) {}

	get(hash: string): Uint8Array | Promise<Uint8Array> {
		const local = this.store.getChunk(hash);
		if (local) return local;
		const inflight = this.pulling.get(hash);
		if (inflight) return inflight;
		const p = this.pull(hash).finally(() => this.pulling.delete(hash));
		this.pulling.set(hash, p);
		return p;
	}

	/** Copies every listed chunk this machine lacks, a whole pack per read; returns how many it copied. */
	async hydrate(hashes: Iterable<string>, concurrency = 4): Promise<number> {
		const missing = [...new Set(hashes)].filter((h) => !this.store.getChunk(h));
		if (!missing.length) return 0;
		const locs = this.store.remoteLocations(missing);
		const byPack = new Map<string, Array<[string, ChunkLocation]>>();
		for (const h of missing) {
			const l = locs.get(h);
			if (!l) throw new Error(`chunk ${h} is missing and the shared tier has no location for it`);
			const list = byPack.get(l.pack);
			if (list) list.push([h, l]);
			else byPack.set(l.pack, [[h, l]]);
		}
		const packs = [...byPack];
		let next = 0;
		const worker = async () => {
			while (next < packs.length) {
				const [key, entries] = packs[next++] as [string, Array<[string, ChunkLocation]>];
				const data = await this.requirePacks().get(key);
				if (!data) throw new Error(`pack ${key} is missing from the shared tier`);
				for (const [h, l] of entries) this.store.putChunk(h, data.slice(l.offset, l.offset + l.length));
			}
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, packs.length) }, worker));
		return missing.length;
	}

	private requirePacks(): PackStore {
		if (!this.packs) throw new Error("no shared tier configured");
		return this.packs;
	}

	private async pull(hash: string): Promise<Uint8Array> {
		const l = this.store.remoteLocations([hash]).get(hash);
		if (!l) throw new Error(`chunk ${hash} is missing and the shared tier has no location for it`);
		const data = await this.requirePacks().getRange(l.pack, l.offset, l.length);
		if (!data) throw new Error(`chunk ${hash} is missing from pack ${l.pack}`);
		this.store.putChunk(hash, data);
		return data;
	}
}

/**
 * Makes the listed local chunks readable from the shared tier: chunks
 * already published (in packs that still exist) are reused, the rest go
 * out in packs of about PACK_BYTES. Returns every chunk's location.
 */
export async function publishChunks(store: MachineStore, packs: PackStore, hashes: Iterable<string>, packBytes = PACK_BYTES): Promise<{ locations: Map<string, ChunkLocation>; packsWritten: number }> {
	const list = [...new Set(hashes)];
	const locations = store.remoteLocations(list);
	const known = [...new Set([...locations.values()].map((l) => l.pack))];
	const alive = await packs.exists(known);
	const gone = known.filter((k) => !alive.has(k));
	if (gone.length) {
		store.deleteRemote({ packs: gone });
		for (const [h, l] of locations) if (!alive.has(l.pack)) locations.delete(h);
	}
	const todo = list.filter((h) => !locations.has(h));
	let packsWritten = 0;
	for (let i = 0; i < todo.length;) {
		const entries: Array<[string, Uint8Array]> = [];
		let size = 0;
		for (; i < todo.length && (size < packBytes || !entries.length); i++) {
			const h = todo[i] as string;
			const data = store.getChunk(h);
			if (!data) throw new Error(`chunk ${h} is not in this machine's store`);
			entries.push([h, data]);
			size += data.byteLength;
		}
		const pack = new Uint8Array(size);
		const placed: Array<[string, ChunkLocation]> = [];
		let off = 0;
		for (const [h, data] of entries) {
			pack.set(data, off);
			placed.push([h, { pack: "", offset: off, length: data.byteLength }]);
			off += data.byteLength;
		}
		const key = `packs/${await hashChunk(pack)}`;
		await packs.put(key, pack);
		packsWritten++;
		for (const [h, l] of placed) locations.set(h, { ...l, pack: key });
		store.putRemote(placed.map(([h, l]) => [h, { ...l, pack: key }]));
	}
	return { locations, packsWritten };
}
