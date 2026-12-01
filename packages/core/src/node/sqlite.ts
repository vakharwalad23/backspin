import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlRow, SqlValue } from "../storage.ts";

/** node:sqlite behind the core Sql interface; `path` ":memory:" for tests. */
export function openSqlite(path: string): Sql {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA journal_mode = WAL");
	let depth = 0;
	return {
		exec<T extends SqlRow>(query: string, ...bindings: SqlValue[]): T[] {
			const st = db.prepare(query);
			if (/^\s*(select|with|pragma)/i.test(query) || /\breturning\b/i.test(query)) return st.all(...bindings) as T[];
			st.run(...bindings);
			return [];
		},
		transaction<T>(fn: () => T): T {
			// Nested calls join the outer transaction, as Durable Object transactionSync does.
			if (depth > 0) return fn();
			db.exec("BEGIN");
			depth++;
			try {
				const r = fn();
				db.exec("COMMIT");
				return r;
			} catch (e) {
				db.exec("ROLLBACK");
				throw e;
			} finally {
				depth--;
			}
		},
	};
}
