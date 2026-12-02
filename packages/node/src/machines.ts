import { rm } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { createLogger } from "@backspin/core/log";
import type { MachineApi } from "@backspin/engine/directory";
import { readCapped, threadResponse } from "./http.ts";
import { machineDb } from "./paths.ts";
import { CALLS, PROXY_BODY_BYTES, type FromThread, type GuestNet, type ThreadData, type ToThread } from "./protocol.ts";

/** The server's end of a terminal: what the machine thread sends back. */
export interface TerminalSink {
	data(bytes: Uint8Array): void;
	closed(): void;
}

const log = createLogger({ trace: "threads" });

const PROXY_TIMEOUT_MS = 60_000;

interface Pending {
	resolve(v: unknown): void;
	reject(e: Error): void;
}

class MachineThread {
	readonly worker: Worker;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	readonly terminals = new Map<number, TerminalSink>();
	/** Set once the thread asked to be reset or died: no new work goes to it. */
	closing = false;
	/** Resolves once the thread has exited and its leftovers are cleaned up. */
	readonly gone: Promise<void>;

	constructor(name: string, data: ThreadData, cleanup: (reason: string) => Promise<void>) {
		this.worker = new Worker(new URL("./thread.mjs", import.meta.url), { workerData: data });
		let reason = "exited";
		let markGone = () => {};
		this.gone = new Promise((r) => (markGone = r));
		this.worker.on("message", (m: FromThread) => {
			try {
				this.receive(m, (r) => {
					reason = r;
					this.closing = true;
					void this.worker.terminate();
				});
			} catch (e) {
				log.log("thread.message_failed", { machine: name, error: String(e) }, "error");
			}
		});
		// Without a listener an uncaught exception or out-of-memory in the thread would end the whole server.
		this.worker.on("error", (e) => log.log("thread.crashed", { machine: name, error: String(e) }, "error"));
		this.worker.on("exit", () => {
			this.closing = true;
			// Calls in flight end like a reset Durable Object's: the next call starts a fresh thread.
			for (const p of this.pending.values()) p.reject(new Error(`machine ${name} was reset`));
			this.pending.clear();
			for (const t of this.terminals.values()) t.closed();
			this.terminals.clear();
			void cleanup(reason).finally(markGone);
		});
	}

	private receive(m: FromThread, reset: (reason: string) => void): void {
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
				p?.resolve(threadResponse(m.status, m.headers, m.body));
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
				reset(m.reason);
				return;
			default: {
				const never: never = m;
				throw new Error(`unknown message ${JSON.stringify(never)}`);
			}
		}
	}

	/** `timeoutMs` fails the caller with `timeoutError` and forgets the answer if it comes later. */
	request<T>(make: (id: number) => ToThread, timeoutMs?: number, timeoutError = "timed out"): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(timeoutError));
			}, timeoutMs);
			const done = <A>(fn: (a: A) => void) => (a: A) => {
				clearTimeout(timer);
				fn(a);
			};
			this.pending.set(id, { resolve: done(resolve as (v: unknown) => void), reject: done(reject) });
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
 * the only way to drop a stopped kernel; the next call starts a fresh one,
 * but only after the old thread has exited, so two never share a database.
 */
export class MachineThreads {
	private readonly threads = new Map<string, MachineThread>();
	private nextTerminal = 1;

	/** `maxForks`: share forks awake at once; each is a thread and a guest's memory, opened from a public link. */
	constructor(private readonly dataDir: string, private readonly guestNet: GuestNet, private readonly maxForks: number) {}

	private async thread(name: string): Promise<MachineThread> {
		for (;;) {
			const t = this.threads.get(name);
			if (t && !t.closing) return t;
			if (!t) break;
			await t.gone;
		}
		const thread = new MachineThread(name, { name, dataDir: this.dataDir, guestNet: this.guestNet }, async (reason) => {
			if (reason === "wiped" || reason === "missing") for (const suffix of ["", "-wal", "-shm"]) await rm(machineDb(this.dataDir, name) + suffix, { force: true });
			if (this.threads.get(name) === thread) this.threads.delete(name);
		});
		this.threads.set(name, thread);
		return thread;
	}

	private awake(prefix: string): number {
		let n = 0;
		for (const [name, t] of this.threads) if (name.startsWith(prefix) && !t.closing) n++;
		return n;
	}

	/** Wakes a machine's thread so its own alarm (persisted in its database) fires: after a server restart. */
	resume(name: string): void {
		void this.thread(name);
	}

	api(name: string): MachineApi {
		const call = async (method: string, args: unknown[]) => {
			if (method === "init" && name.startsWith("share/") && this.awake("share/") >= this.maxForks)
				throw new Error(`[503] this server has ${this.maxForks} share forks open; try again later`);
			return (await this.thread(name)).request((id) => ({ kind: "call", id, method, args }));
		};
		const methods: Record<string, unknown> = {};
		for (const method of CALLS) methods[method] = (...args: unknown[]) => call(method, args);
		methods.httpPort = async (trace: string, port: number, path: string, req: Request) => {
			const hasBody = req.method !== "GET" && req.method !== "HEAD";
			const body = hasBody ? await readCapped(req.body, PROXY_BODY_BYTES) : null;
			if (hasBody && body === null) throw new Error(`[413] request bodies through the port proxy are limited to ${PROXY_BODY_BYTES >> 20} MiB`);
			const thread = await this.thread(name);
			return thread.request((id) => ({ kind: "http", id, trace, port, path, method: req.method, headers: [...req.headers], body }),
				PROXY_TIMEOUT_MS, `[504] guest port ${port} did not answer within ${PROXY_TIMEOUT_MS / 1000} s`);
		};
		return methods as unknown as MachineApi;
	}

	/** Opens a terminal on the machine; returns how to write input and close it. */
	async terminal(name: string, trace: string, size: { cols: number; rows: number }, sink: TerminalSink): Promise<{ input(data: string | Uint8Array): void; close(): void }> {
		const t = await this.thread(name);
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
