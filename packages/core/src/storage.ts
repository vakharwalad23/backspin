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
 * The shared tier: content-addressed chunks other machines can read (R2 on
 * Cloudflare, a directory or S3 elsewhere). Keys are chunk hashes.
 */
export interface RemoteChunkStore {
	has(hashes: readonly string[]): Promise<Set<string>>;
	get(hash: string): Promise<Uint8Array | null>;
	put(hash: string, data: Uint8Array): Promise<void>;
	delete(hashes: readonly string[]): Promise<void>;
	list(): AsyncIterable<{ hash: string; uploadedMs: number }>;
}

/** Read-only blobs with ranged reads (the distro image). */
export interface BlobSource {
	getRange(key: string, offset: number, length: number): Promise<Uint8Array>;
}
