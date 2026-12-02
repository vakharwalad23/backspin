import type { Sql } from "@backspin/core/storage";

const TABLE = "CREATE TABLE IF NOT EXISTS host_alarm (k INTEGER PRIMARY KEY CHECK (k = 0), at INTEGER NOT NULL)";
const MAX_RETRIES = 6;

/**
 * One alarm per machine database, kept like a Durable Object's: the row
 * stays until the handler returns without setting a new one, and a handler
 * that throws runs again (2 s, doubling, 6 times). The table is created on
 * the first set, so reading creates nothing.
 */
export function sqliteAlarms(sql: Sql, handler: (retryCount: number) => Promise<void>) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const hasTable = () => sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'host_alarm'").length > 0;
	const pending = (): number | null => (hasTable() ? (sql.exec<{ at: number }>("SELECT at FROM host_alarm")[0]?.at ?? null) : null);
	const arm = (fireAtMs: number, rowAtMs: number, retry: number) => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => void fire(rowAtMs, retry), Math.max(0, fireAtMs - Date.now()));
	};
	const fire = async (rowAtMs: number, retry: number) => {
		timer = null;
		try {
			await handler(retry);
			if (hasTable()) sql.exec("DELETE FROM host_alarm WHERE at = ?", rowAtMs);
		} catch {
			// A handler that set or deleted the alarm before throwing has already decided what comes next.
			if (!timer && pending() === rowAtMs && retry < MAX_RETRIES) arm(Date.now() + 2000 * 2 ** retry, rowAtMs, retry + 1);
		}
	};
	return {
		set(atMs: number): void {
			sql.exec(TABLE);
			sql.exec("INSERT INTO host_alarm (k, at) VALUES (0, ?) ON CONFLICT (k) DO UPDATE SET at = excluded.at", atMs);
			arm(atMs, atMs, 0);
		},
		delete(): void {
			if (hasTable()) sql.exec("DELETE FROM host_alarm");
			if (timer) clearTimeout(timer);
			timer = null;
		},
		pending,
		/** Arms the stored alarm, if any: after the thread (or the server) starts. */
		resume(): void {
			const at = pending();
			if (at !== null) arm(at, at, 0);
		},
	};
}
