import { rm } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { MachineApi } from "@backspin/engine/directory";
import { machineDb } from "./paths.ts";
import { CALLS, type FromThread, type GuestNet, type ThreadData, type ToThread } from "./protocol.ts";

/** The server's end of a terminal: what the machine thread sends back. */
export interface TerminalSink {
	data(bytes: Uint8Array): void;
	closed(): void;
}

interface Pending {
	resolve(v: unknown): void;
	reject(e: Error): void;
}

class MachineThread {
	readonly worker: Worker;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	readonly terminals = new Map<number, TerminalSink>();

	constructor(name: string, data: ThreadData, onGone: (reason: string) => void) {
		this.worker = new Worker(new URL("./thread.mjs", import.meta.url), { workerData: data });
		this.worker.on("message", (m: FromThread) => {
			switch (m.kind) {
				case "result": {
					const p = this.pending.get(m.id);
					this.pending.delete(m.id);
					if (m.ok) p?.resolve(m.value);
					else p?.reject(new Error(m.error));
					return;
				}
				case "http-result": {
					const p = this.pending.get(m.id);
					this.pending.delete(m.id);
					p?.resolve(new Response(m.status === 204 || m.status === 304 ? null : m.body, { status: m.status, headers: m.headers }));
					return;
				}
				case "term-out":
					this.terminals.get(m.sid)?.data(m.data);
					return;
				case "term-closed":
					this.terminals.get(m.sid)?.closed();
					this.terminals.delete(m.sid);
					return;
				case "reset":
					onGone(m.reason);
					return;
				default: {
					const never: never = m;
					throw new Error(`unknown message ${JSON.stringify(never)}`);
				}
			}
		});
		this.worker.on("exit", () => {
			// Calls in flight end like a reset Durable Object's: the next call starts a fresh thread.
			for (const p of this.pending.values()) p.reject(new Error(`machine ${name} was reset`));
			this.pending.clear();
			for (const t of this.terminals.values()) t.closed();
			this.terminals.clear();
		});
	}

	request<T>(make: (id: number) => ToThread): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
			this.worker.postMessage(make(id));
		});
	}

	send(m: ToThread): void {
		this.worker.postMessage(m);
	}
}

/**
 * One worker thread per awake machine, started on first use. A reset (a
 * rewind, an idle sleep, a deleted machine) terminates the thread, which is
 * the only way to drop a stopped kernel; the next call starts a fresh one.
 */
export class MachineThreads {
	private readonly threads = new Map<string, MachineThread>();
	private nextTerminal = 1;

	constructor(private readonly dataDir: string, private readonly guestNet: GuestNet) {}

	private thread(name: string): MachineThread {
		let t = this.threads.get(name);
		if (!t) {
			const thread = new MachineThread(name, { name, dataDir: this.dataDir, guestNet: this.guestNet }, (reason) => {
				if (this.threads.get(name) === thread) this.threads.delete(name);
				void thread.worker.terminate().then(async () => {
					if (reason === "wiped" || reason === "missing") for (const suffix of ["", "-wal", "-shm"]) await rm(machineDb(this.dataDir, name) + suffix, { force: true });
				});
			});
			t = thread;
			this.threads.set(name, t);
		}
		return t;
	}

	/** Wakes a machine's thread so its own alarm (persisted in its database) fires: after a server restart. */
	resume(name: string): void {
		this.thread(name);
	}

	api(name: string): MachineApi {
		const call = (method: string, args: unknown[]) => this.thread(name).request((id) => ({ kind: "call", id, method, args }));
		const methods: Record<string, unknown> = {};
		for (const method of CALLS) methods[method] = (...args: unknown[]) => call(method, args);
		methods.httpPort = async (trace: string, port: number, path: string, req: Request) => {
			const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
			return this.thread(name).request((id) => ({ kind: "http", id, trace, port, path, method: req.method, headers: [...req.headers], body }));
		};
		return methods as unknown as MachineApi;
	}

	/** Opens a terminal on the machine; returns how to write input and close it. */
	terminal(name: string, trace: string, size: { cols: number; rows: number }, sink: TerminalSink): { input(data: string | Uint8Array): void; close(): void } {
		const t = this.thread(name);
		const sid = this.nextTerminal++;
		t.terminals.set(sid, sink);
		t.send({ kind: "term-open", sid, trace, cols: size.cols, rows: size.rows });
		return {
			input: (data) => t.send({ kind: "term-in", sid, data }),
			close: () => {
				t.terminals.delete(sid);
				t.send({ kind: "term-close", sid });
			},
		};
	}

	async stop(): Promise<void> {
		await Promise.all([...this.threads.values()].map((t) => t.worker.terminate()));
		this.threads.clear();
	}
}
