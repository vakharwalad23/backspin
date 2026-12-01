import type { PackStore, Sql } from "../src/storage.ts";

export type WithSql = <T>(fn: (sql: Sql) => Promise<T> | T) => Promise<T>;

export function memoryPacks(): PackStore & { data: Map<string, { data: Uint8Array; uploadedMs: number }>; puts: number } {
	const data = new Map<string, { data: Uint8Array; uploadedMs: number }>();
	const store = {
		data,
		puts: 0,
		async put(key: string, bytes: Uint8Array) {
			store.puts++;
			data.set(key, { data: bytes.slice(), uploadedMs: Date.now() });
		},
		async get(key: string) {
			return data.get(key)?.data ?? null;
		},
		async getRange(key: string, offset: number, length: number) {
			return data.get(key)?.data.slice(offset, offset + length) ?? null;
		},
		async exists(keys: readonly string[]) {
			return new Set(keys.filter((k) => data.has(k)));
		},
		async delete(keys: readonly string[]) {
			for (const k of keys) data.delete(k);
		},
		async *list() {
			for (const [key, v] of data) yield { key, uploadedMs: v.uploadedMs };
		},
	};
	return store;
}
