import type { RemoteChunkStore, Sql } from "../src/storage.ts";

export type WithSql = <T>(fn: (sql: Sql) => Promise<T> | T) => Promise<T>;

export function memoryRemote(): RemoteChunkStore & { data: Map<string, { data: Uint8Array; uploadedMs: number }> } {
	const data = new Map<string, { data: Uint8Array; uploadedMs: number }>();
	return {
		data,
		async has(hashes) {
			return new Set(hashes.filter((h) => data.has(h)));
		},
		async get(hash) {
			return data.get(hash)?.data ?? null;
		},
		async put(hash, bytes) {
			data.set(hash, { data: bytes.slice(), uploadedMs: Date.now() });
		},
		async delete(hashes) {
			for (const h of hashes) data.delete(h);
		},
		async *list() {
			for (const [hash, v] of data) yield { hash, uploadedMs: v.uploadedMs };
		},
	};
}
