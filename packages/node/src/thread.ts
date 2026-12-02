import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { fsPackStore } from "@backspin/core/node/fs-packs";
import { MachineStore } from "@backspin/core/machine-store";
import { openSqlite } from "@backspin/core/node/sqlite";
import type { MachineHost, TerminalSocket } from "@backspin/engine/host";
import { DEFAULT_MEMORY_MIB } from "@backspin/engine/kernel";
import { MachineEngine } from "@backspin/engine/machine";
import { coreDevices, createKernelOn } from "unkernel/core";
import { cachedImage } from "./image.ts";
import { guestNetwork } from "./net.ts";
import { machineDb } from "./paths.ts";
import { CALLS, type FromThread, type ThreadData, type ToThread } from "./protocol.ts";
import { fsRecords } from "./records.ts";

// One machine per worker thread: unkernel runs one kernel per thread, and
// terminating the thread is how a reset frees a stopped kernel's memory.
const port = parentPort;
if (!port) throw new Error("thread.ts runs as a worker thread");
const { name, dataDir, guestNet } = workerData as ThreadData;
const post = (m: FromThread) => port.postMessage(m);

const sql = openSqlite(machineDb(dataDir, name));
const ALARM_TABLE = "CREATE TABLE IF NOT EXISTS host_alarm (k INTEGER PRIMARY KEY CHECK (k = 0), at INTEGER NOT NULL)";
const hasAlarmTable = () => sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'host_alarm'").length > 0;
let timer: ReturnType<typeof setTimeout> | null = null;

const kernel = readFile(fileURLToPath(import.meta.resolve("unkernel/unkernel.wasm"))).then((b) => WebAssembly.compile(b));
const records = fsRecords(dataDir);

function schedule(atMs: number): void {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		timer = null;
		if (hasAlarmTable()) sql.exec("DELETE FROM host_alarm");
		void engine.then((e) => e.alarm(0)).catch(() => {});
	}, Math.max(0, atMs - Date.now()));
}

const engine = kernel.then((module) => {
	const platform = { defaultKernel: () => module, defaultMemoryMiB: () => DEFAULT_MEMORY_MIB, devices: coreDevices };
	const host: MachineHost = {
		sql,
		packs: fsPackStore(dataDir),
		kernel: module,
		putRecord: (key, value) => records.put(key, value),
		deleteRecord: (key) => records.delete(key),
		image: () => cachedImage(dataDir),
		// Node compiles wasm at run time, so the JIT is on here.
		startKernel: (opts) => createKernelOn(platform, { jit: true, ...opts }),
		network: (onError) => guestNetwork(guestNet, onError),
		setAlarm: async (atMs) => {
			sql.exec(ALARM_TABLE);
			sql.exec("INSERT INTO host_alarm (k, at) VALUES (0, ?) ON CONFLICT (k) DO UPDATE SET at = excluded.at", atMs);
			schedule(atMs);
		},
		deleteAlarm: async () => {
			if (hasAlarmTable()) sql.exec("DELETE FROM host_alarm");
			if (timer) clearTimeout(timer);
			timer = null;
		},
		deleteAll: async () => {
			if (timer) clearTimeout(timer);
			for (const r of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")) sql.exec(`DROP TABLE "${r.name}"`);
		},
		// node:sqlite writes are durable when exec returns; the server terminates this thread.
		reset: async (reason) => {
			post({ kind: "reset", reason });
			return new Promise<never>(() => {});
		},
	};
	const due = hasAlarmTable() ? sql.exec<{ at: number }>("SELECT at FROM host_alarm")[0] : undefined;
	if (due) schedule(due.at);
	return new MachineEngine(host);
});

/** Input and a close that arrive while the machine boots wait here until the shell is attached. */
interface Terminal {
	input?: (d: string | Uint8Array) => void;
	closed?: () => void;
	early: Array<string | Uint8Array>;
	ended: boolean;
}
const terminals = new Map<number, Terminal>();
// A paste during boot fits in 4096 frames; beyond that, early input is dropped.
const EARLY_FRAMES = 4096;

// A thread for a name that holds no machine (an expired fork's link, a deleted machine) ends itself.
function endIfEmpty(): void {
	if (!MachineStore.exists(sql) && !terminals.size) post({ kind: "reset", reason: "missing" });
}

port.on("message", (m: ToThread) => {
	void (async () => {
		const e = await engine;
		switch (m.kind) {
			case "call": {
				if (!CALLS.has(m.method)) return post({ kind: "result", id: m.id, ok: false, error: `[400] no method ${m.method}` });
				try {
					const fn = (e as unknown as Record<string, (...a: unknown[]) => unknown>)[m.method] as (...a: unknown[]) => unknown;
					post({ kind: "result", id: m.id, ok: true, value: await fn.apply(e, m.args) });
				} catch (err) {
					post({ kind: "result", id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
				}
				endIfEmpty();
				return;
			}
			case "http": {
				try {
					const req = new Request("http://guest/", { method: m.method, headers: m.headers, body: m.body });
					const res = await e.httpPort(m.trace, m.port, m.path, req);
					post({ kind: "http-result", id: m.id, status: res.status, headers: [...res.headers], body: await res.arrayBuffer() });
				} catch (err) {
					post({ kind: "result", id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
				}
				return;
			}
			case "term-open": {
				const t: Terminal = { early: [], ended: false };
				terminals.set(m.sid, t);
				const socket: TerminalSocket = {
					send: (data) => post({ kind: "term-out", sid: m.sid, data }),
					close: () => {
						terminals.delete(m.sid);
						post({ kind: "term-closed", sid: m.sid });
					},
					onMessage: (fn) => {
						t.input = fn;
						for (const d of t.early.splice(0)) fn(d);
					},
					onClose: (fn) => {
						t.closed = fn;
						if (t.ended) fn();
					},
				};
				await e.terminal(m.trace, socket, { cols: m.cols, rows: m.rows }).catch(() => socket.close());
				endIfEmpty();
				return;
			}
			case "term-in": {
				const t = terminals.get(m.sid);
				if (t?.input) t.input(m.data);
				else if (t && t.early.length < EARLY_FRAMES) t.early.push(m.data);
				return;
			}
			case "term-close": {
				const t = terminals.get(m.sid);
				if (t) t.ended = true;
				t?.closed?.();
				terminals.delete(m.sid);
				return;
			}
			default: {
				const never: never = m;
				throw new Error(`unknown message ${JSON.stringify(never)}`);
			}
		}
	})();
});
