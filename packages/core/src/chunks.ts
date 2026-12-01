import type { MachineStore } from "./machine-store.ts";
import type { RemoteChunkStore } from "./storage.ts";

/**
 * Chunk reads for one machine: its own SQLite first, then the shared tier
 * (a branch or share pulls what it lacks lazily and keeps a local copy).
 */
export class ChunkSource {
	private readonly pulling = new Map<string, Promise<Uint8Array>>();

	constructor(
		private readonly store: MachineStore,
		private readonly remote: RemoteChunkStore | null = null,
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

	/** Copies every listed chunk this machine lacks from the shared tier. */
	async hydrate(hashes: Iterable<string>, concurrency = 16): Promise<number> {
		const missing = [...hashes].filter((h) => !this.store.getChunk(h));
		let next = 0;
		const worker = async () => {
			while (next < missing.length) {
				const h = missing[next++] as string;
				await this.get(h);
			}
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
		return missing.length;
	}

	private async pull(hash: string): Promise<Uint8Array> {
		if (!this.remote) throw new Error(`chunk ${hash} is missing and there is no shared store`);
		const data = await this.remote.get(hash);
		if (!data) throw new Error(`chunk ${hash} is missing locally and in the shared store`);
		this.store.putChunk(hash, data);
		return data;
	}
}

/** Uploads the listed local chunks the shared tier lacks; returns how many. */
export async function publishChunks(store: MachineStore, remote: RemoteChunkStore, hashes: Iterable<string>, concurrency = 16): Promise<number> {
	const list = [...new Set(hashes)];
	const present = await remote.has(list);
	const todo = list.filter((h) => !present.has(h));
	let next = 0;
	const worker = async () => {
		while (next < todo.length) {
			const h = todo[next++] as string;
			const data = store.getChunk(h);
			if (!data) throw new Error(`chunk ${h} is not in this machine's store`);
			await remote.put(h, data);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
	return todo.length;
}
