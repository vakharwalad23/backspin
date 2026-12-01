import type { RemoteChunkStore } from "@backspin/core/storage";

const PREFIX = "chunks/";

/** The shared chunk tier in R2: one object per chunk, keyed by hash, deduped across machines. */
export function r2ChunkStore(bucket: R2Bucket): RemoteChunkStore {
	return {
		async has(hashes) {
			const out = new Set<string>();
			let next = 0;
			const worker = async () => {
				while (next < hashes.length) {
					const h = hashes[next++] as string;
					if (await bucket.head(PREFIX + h)) out.add(h);
				}
			};
			await Promise.all(Array.from({ length: Math.min(16, hashes.length) }, worker));
			return out;
		},
		async get(hash) {
			const o = await bucket.get(PREFIX + hash);
			return o ? new Uint8Array(await o.arrayBuffer()) : null;
		},
		async put(hash, data) {
			await bucket.put(PREFIX + hash, data);
		},
		async delete(hashes) {
			for (let i = 0; i < hashes.length; i += 1000) await bucket.delete(hashes.slice(i, i + 1000).map((h) => PREFIX + h));
		},
		async *list() {
			let cursor: string | undefined;
			do {
				const page = await bucket.list({ prefix: PREFIX, cursor });
				for (const o of page.objects) yield { hash: o.key.slice(PREFIX.length), uploadedMs: o.uploaded.getTime() };
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		},
	};
}
