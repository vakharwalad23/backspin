import type { Sql, SqlRow, SqlValue } from "../storage.ts";

/** The slice of Durable Object storage this adapter uses (structural, so core imports no Cloudflare API). */
export interface DurableSqlStorage {
	sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } };
	transactionSync<T>(fn: () => T): T;
}

function toBinding(v: SqlValue): unknown {
	if (!(v instanceof Uint8Array)) return v;
	return v.byteOffset === 0 && v.byteLength === v.buffer.byteLength ? v.buffer : v.slice().buffer;
}

function fromColumn(v: unknown): SqlValue {
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	return v as SqlValue;
}

/** Durable Object SQLite behind the core Sql interface. */
export function durableSql(storage: DurableSqlStorage): Sql {
	return {
		exec<T extends SqlRow>(query: string, ...bindings: SqlValue[]): T[] {
			const rows = storage.sql.exec(query, ...bindings.map(toBinding)).toArray();
			for (const r of rows) for (const k in r) r[k] = fromColumn(r[k]);
			return rows as T[];
		},
		transaction: (fn) => storage.transactionSync(fn),
	};
}
