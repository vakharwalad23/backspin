import {
	decodeDiskEntries,
	decodeMemoryHashes,
	encodeDiskEntries,
	encodeMemoryHashes,
	isCheckpointReason,
	type Manifest,
	type ManifestSummary,
} from "./manifest.ts";
import type { ChunkLocation, Sql, SqlValue } from "./storage.ts";

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS chunks (hash TEXT PRIMARY KEY, data BLOB NOT NULL, created_ms INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS manifests (
		id TEXT PRIMARY KEY, parent TEXT, created_ms INTEGER NOT NULL, uptime_ms INTEGER NOT NULL,
		reason TEXT NOT NULL, label TEXT, memory_bytes INTEGER NOT NULL, memory_chunk INTEGER NOT NULL,
		memory BLOB NOT NULL, disk_size INTEGER NOT NULL, disk_chunk INTEGER NOT NULL, disk_gen INTEGER NOT NULL,
		disk BLOB NOT NULL, host TEXT NOT NULL, bytes_new INTEGER NOT NULL, bytes_total INTEGER NOT NULL,
		chunks_new INTEGER NOT NULL, chunks_total INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
		kernel TEXT NOT NULL DEFAULT '')`,
	`CREATE INDEX IF NOT EXISTS manifests_created ON manifests (created_ms)`,
	`CREATE TABLE IF NOT EXISTS disk_head (idx INTEGER PRIMARY KEY, hash TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS remote (hash TEXT PRIMARY KEY, pack TEXT NOT NULL, off INTEGER NOT NULL, len INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS pins (checkpoint TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY (checkpoint, ref))`,
];

export interface StoreStats {
	rowsWritten: number;
	bytesWritten: number;
	chunksWritten: number;
}

// A checkpoint is pinned by a user's label (the column) or by any share or branch that still needs it (pins).
const SUMMARY_COLS = "id, parent, created_ms, uptime_ms, reason, label, bytes_new, bytes_total, chunks_new, chunks_total, kernel, "
	+ "(pinned OR EXISTS (SELECT 1 FROM pins WHERE pins.checkpoint = manifests.id)) AS pinned";

type Row = Record<string, SqlValue>;

function num(v: SqlValue | undefined): number {
	if (typeof v !== "number") throw new Error(`expected a number column, got ${typeof v}`);
	return v;
}
function str(v: SqlValue | undefined): string {
	if (typeof v !== "string") throw new Error(`expected a text column, got ${typeof v}`);
	return v;
}
function blob(v: SqlValue | undefined): Uint8Array {
	if (!(v instanceof Uint8Array)) throw new Error(`expected a blob column, got ${typeof v}`);
	return v;
}

function summaryOf(r: Row): ManifestSummary {
	const reason = str(r.reason);
	if (!isCheckpointReason(reason)) throw new Error(`unknown checkpoint reason ${reason}`);
	return {
		id: str(r.id),
		parent: r.parent === null ? null : str(r.parent),
		createdMs: num(r.created_ms),
		uptimeMs: num(r.uptime_ms),
		reason,
		label: r.label === null ? null : str(r.label),
		kernel: str(r.kernel),
		bytesNew: num(r.bytes_new),
		bytesTotal: num(r.bytes_total),
		chunksNew: num(r.chunks_new),
		chunksTotal: num(r.chunks_total),
		pinned: num(r.pinned) === 1,
	};
}

/**
 * One machine's history in one SQLite database: content-addressed chunks,
 * checkpoint manifests, the live data disk's chunk map and a little meta.
 */
export class MachineStore {
	readonly stats: StoreStats = { rowsWritten: 0, bytesWritten: 0, chunksWritten: 0 };

	constructor(readonly sql: Sql) {
		for (const q of SCHEMA) sql.exec(q);
		// Databases created before checkpoints recorded their kernel build.
		if (!sql.exec("SELECT 1 AS x FROM pragma_table_info('manifests') WHERE name = 'kernel'").length)
			sql.exec("ALTER TABLE manifests ADD COLUMN kernel TEXT NOT NULL DEFAULT ''");
		// Before pins were counted, shares, branches, diffs and internal labels set the column for good; only a user's label keeps it.
		// Their consumers read from the shared tier (records keep those packs), so releasing the source loses nothing they need.
		if (!sql.exec("SELECT 1 AS x FROM meta WHERE key = 'pins_counted'").length) {
			sql.exec("UPDATE manifests SET pinned = 0 WHERE pinned = 1 AND (reason != 'manual' OR label IS NULL OR label IN ('branch point', 'diff', 'shared'))");
			sql.exec("INSERT INTO meta (key, value) VALUES ('pins_counted', '1')");
		}
	}

	/** Whether `sql` already holds a machine; reading the catalog creates nothing. */
	static exists(sql: Sql): boolean {
		return sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").length > 0;
	}

	transaction<T>(fn: () => T): T {
		return this.sql.transaction(fn);
	}

	hasChunks(hashes: Iterable<string>): Set<string> {
		const out = new Set<string>();
		const list = [...hashes];
		// 100 bound parameters per statement is the Durable Object limit.
		for (let i = 0; i < list.length; i += 90) {
			const part = list.slice(i, i + 90);
			const rows = this.sql.exec(`SELECT hash FROM chunks WHERE hash IN (${part.map(() => "?").join(",")})`, ...part);
			for (const r of rows) out.add(str(r.hash));
		}
		return out;
	}

	getChunk(hash: string): Uint8Array | null {
		const r = this.sql.exec("SELECT data FROM chunks WHERE hash = ?", hash)[0];
		return r ? blob(r.data) : null;
	}

	/** Stores a chunk unless present; returns whether it was new. */
	putChunk(hash: string, data: Uint8Array, nowMs = Date.now()): boolean {
		if (this.sql.exec("SELECT 1 AS x FROM chunks WHERE hash = ?", hash).length) return false;
		this.sql.exec("INSERT INTO chunks (hash, data, created_ms) VALUES (?, ?, ?)", hash, data, nowMs);
		this.stats.rowsWritten++;
		this.stats.chunksWritten++;
		this.stats.bytesWritten += data.byteLength;
		return true;
	}

	deleteChunks(hashes: readonly string[]): void {
		for (let i = 0; i < hashes.length; i += 90) {
			const part = hashes.slice(i, i + 90);
			this.sql.exec(`DELETE FROM chunks WHERE hash IN (${part.map(() => "?").join(",")})`, ...part);
		}
	}

	chunkHashes(): string[] {
		return this.sql.exec("SELECT hash FROM chunks").map((r) => str(r.hash));
	}

	chunkTotals(): { count: number; bytes: number } {
		const r = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS b FROM chunks")[0];
		return { count: num(r?.n), bytes: num(r?.b) };
	}

	/** Where chunks were published in (or imported from) the shared tier. */
	remoteLocations(hashes: Iterable<string>): Map<string, ChunkLocation> {
		const out = new Map<string, ChunkLocation>();
		const list = [...hashes];
		for (let i = 0; i < list.length; i += 90) {
			const part = list.slice(i, i + 90);
			for (const r of this.sql.exec(`SELECT hash, pack, off, len FROM remote WHERE hash IN (${part.map(() => "?").join(",")})`, ...part))
				out.set(str(r.hash), { pack: str(r.pack), offset: num(r.off), length: num(r.len) });
		}
		return out;
	}

	putRemote(entries: Iterable<[string, ChunkLocation]>): void {
		for (const [hash, l] of entries) {
			this.sql.exec("INSERT INTO remote (hash, pack, off, len) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO UPDATE SET pack = excluded.pack, off = excluded.off, len = excluded.len", hash, l.pack, l.offset, l.length);
			this.stats.rowsWritten++;
		}
	}

	deleteRemote(where: { packs?: readonly string[]; hashesNotIn?: ReadonlySet<string> }): void {
		for (const p of where.packs ?? []) this.sql.exec("DELETE FROM remote WHERE pack = ?", p);
		if (where.hashesNotIn) {
			const dead = this.sql.exec("SELECT hash FROM remote").map((r) => str(r.hash)).filter((h) => !where.hashesNotIn?.has(h));
			for (let i = 0; i < dead.length; i += 90) {
				const part = dead.slice(i, i + 90);
				this.sql.exec(`DELETE FROM remote WHERE hash IN (${part.map(() => "?").join(",")})`, ...part);
			}
		}
	}

	headMap(): Map<number, string> {
		return new Map(this.sql.exec("SELECT idx, hash FROM disk_head").map((r) => [num(r.idx), str(r.hash)]));
	}

	writeHead(changes: ReadonlyMap<number, string>): void {
		for (const [idx, hash] of changes) {
			this.sql.exec("INSERT INTO disk_head (idx, hash) VALUES (?, ?) ON CONFLICT (idx) DO UPDATE SET hash = excluded.hash", idx, hash);
			this.stats.rowsWritten++;
		}
	}

	replaceHead(map: ReadonlyMap<number, string>): void {
		this.sql.exec("DELETE FROM disk_head");
		this.writeHead(map);
	}

	putManifest(m: Manifest): void {
		const memory = encodeMemoryHashes(m.memory.hashes);
		const disk = encodeDiskEntries(m.disk.entries);
		this.sql.exec(
			`INSERT INTO manifests (id, parent, created_ms, uptime_ms, reason, label, memory_bytes, memory_chunk, memory,
				disk_size, disk_chunk, disk_gen, disk, host, bytes_new, bytes_total, chunks_new, chunks_total, pinned, kernel)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			m.id, m.parent, m.createdMs, m.uptimeMs, m.reason, m.label, m.memory.bytes, m.memory.chunkSize, memory,
			m.disk.size, m.disk.chunkSize, m.disk.gen, disk, m.host, m.bytesNew, m.bytesTotal, m.chunksNew, m.chunksTotal,
			m.pinned ? 1 : 0, m.kernel,
		);
		this.stats.rowsWritten++;
		this.stats.bytesWritten += memory.byteLength + disk.byteLength + m.host.length;
	}

	getManifest(id: string): Manifest | null {
		const r = this.sql.exec("SELECT * FROM manifests WHERE id = ?", id)[0];
		if (!r) return null;
		return {
			...summaryOf(r),
			memory: { bytes: num(r.memory_bytes), chunkSize: num(r.memory_chunk), hashes: decodeMemoryHashes(blob(r.memory)) },
			disk: { size: num(r.disk_size), chunkSize: num(r.disk_chunk), gen: num(r.disk_gen), entries: decodeDiskEntries(blob(r.disk)) },
			host: str(r.host),
		};
	}

	/** Oldest first. */
	listManifests(): ManifestSummary[] {
		return this.sql.exec(`SELECT ${SUMMARY_COLS} FROM manifests ORDER BY created_ms, id`).map(summaryOf);
	}

	/** The newest checkpoint taken at or before `ms`. */
	manifestAtOrBefore(ms: number): ManifestSummary | null {
		const r = this.sql.exec(`SELECT ${SUMMARY_COLS} FROM manifests WHERE created_ms <= ? ORDER BY created_ms DESC, id DESC LIMIT 1`, ms)[0];
		return r ? summaryOf(r) : null;
	}

	/** `ref` names who needs the checkpoint ("share:<id>", "branch:<machine>"). */
	addPin(checkpoint: string, ref: string): void {
		this.sql.exec("INSERT OR IGNORE INTO pins (checkpoint, ref) VALUES (?, ?)", checkpoint, ref);
		this.stats.rowsWritten++;
	}

	removePins(ref: string): void {
		this.sql.exec("DELETE FROM pins WHERE ref = ?", ref);
	}

	deleteManifests(ids: readonly string[]): void {
		for (const id of ids) {
			this.sql.exec("DELETE FROM manifests WHERE id = ?", id);
			this.sql.exec("DELETE FROM pins WHERE checkpoint = ?", id);
		}
	}

	/** Raw memory and disk blobs of every manifest, for GC marking without decoding hosts. */
	*manifestRefs(): Generator<{ memory: Uint8Array; disk: Uint8Array }> {
		for (const r of this.sql.exec("SELECT memory, disk FROM manifests")) yield { memory: blob(r.memory), disk: blob(r.disk) };
	}

	getMeta(key: string): string | null {
		const r = this.sql.exec("SELECT value FROM meta WHERE key = ?", key)[0];
		return r ? str(r.value) : null;
	}

	setMeta(key: string, value: string): void {
		this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
		this.stats.rowsWritten++;
	}

	/** A fresh disk write generation, larger than any before it on this machine. */
	nextGen(atLeast = 0): number {
		const gen = Math.max(Number(this.getMeta("gen") ?? "0"), atLeast) + 1;
		this.setMeta("gen", String(gen));
		return gen;
	}
}
