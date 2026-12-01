export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

/**
 * A synchronous SQLite handle. Durable Object storage and node:sqlite both
 * fit it with a thin adapter, so the schema and all queries live in core.
 */
export interface Sql {
	exec<T extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): T[];
	transaction<T>(fn: () => T): T;
}

/**
 * The shared tier other machines read from (R2 on Cloudflare, a directory
 * or S3 elsewhere): immutable packs of chunks, so a transfer is a few large
 * writes instead of one write per chunk.
 */
export interface PackStore {
	put(key: string, data: Uint8Array): Promise<void>;
	get(key: string): Promise<Uint8Array | null>;
	getRange(key: string, offset: number, length: number): Promise<Uint8Array | null>;
	exists(keys: readonly string[]): Promise<Set<string>>;
	delete(keys: readonly string[]): Promise<void>;
	list(): AsyncIterable<{ key: string; uploadedMs: number }>;
}

/** Where a chunk sits in the shared tier. */
export interface ChunkLocation {
	pack: string;
	offset: number;
	length: number;
}
