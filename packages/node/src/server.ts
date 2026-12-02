import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { fsPackStore } from "@backspin/core/node/fs-packs";
import { openSqlite } from "@backspin/core/node/sqlite";
import { createLogger, newTraceId } from "@backspin/core/log";
import type { Directory, ProjectApi } from "@backspin/engine/directory";
import { ProjectStore } from "@backspin/engine/project";
import { handle, type RouterHost } from "@backspin/engine/router";
import { sweepShared } from "@backspin/engine/shared-gc";
import { toRequest } from "./http.ts";
import { MachineThreads } from "./machines.ts";
import { machineDb, machineNameOf, projectDb } from "./paths.ts";
import type { GuestNet } from "./protocol.ts";
import { fsRecords } from "./records.ts";

const PORT = Number(process.env.PORT ?? 9090);
const DATA = resolve(process.env.BACKSPIN_DATA ?? "data");
const WEB = resolve(process.env.BACKSPIN_WEB ?? fileURLToPath(new URL("../../web/dist", import.meta.url)));
const GUEST_NET = (process.env.BACKSPIN_GUEST_NET ?? "public") as GuestNet;
if (!["public", "all", "none"].includes(GUEST_NET)) throw new Error("BACKSPIN_GUEST_NET must be public, all or none");
const MAX_FORKS = Number(process.env.BACKSPIN_MAX_FORKS ?? 16);
if (!Number.isInteger(MAX_FORKS) || MAX_FORKS < 0) throw new Error("BACKSPIN_MAX_FORKS must be a whole number");

// unkernel needs JSPI; Node 24 keeps it behind a flag, which applies to the machine threads started after this.
if (typeof (WebAssembly as { Suspending?: unknown }).Suspending !== "function") setFlagsFromString("--experimental-wasm-jspi");

const log = createLogger({ trace: "server" });
const threads = new MachineThreads(DATA, GUEST_NET, MAX_FORKS);

const emptyProject = new ProjectStore(openSqlite(":memory:"));

/** Project stores open on first use; a project that was never created gets no file until something writes it. */
const projects = new Map<string, ProjectStore>();
const WRITES = new Set(["createKey", "addMachine", "addShare"]);
function projectApi(id: string): ProjectApi {
	const open = (create: boolean): ProjectStore | null => {
		const cached = projects.get(id);
		if (cached) return cached;
		const file = projectDb(DATA, id);
		if (!create && !existsSync(file)) return null;
		const store = new ProjectStore(openSqlite(file));
		projects.set(id, store);
		return store;
	};
	return new Proxy({} as ProjectApi, {
		get: (_t, method: string) => async (...args: unknown[]) => {
			const store = open(WRITES.has(method)) ?? emptyProject;
			const fn = (store as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
			if (typeof fn !== "function") throw new Error(`no project method ${method}`);
			return fn.apply(store, args);
		},
	});
}

const dir: Directory = { machine: (name) => threads.api(name), project: projectApi, records: fsRecords(DATA) };

/** Fixed one-minute windows, in memory: one process serves every request. */
const LIMITS = { key: 600, share: 20 } as const;
const windows = new Map<string, { start: number; count: number }>();
function allow(kind: "key" | "share", key: string): boolean {
	const now = Date.now(), id = `${kind}:${key}`;
	if (windows.size > 10_000) for (const [k, w] of windows) if (now - w.start >= 60_000) windows.delete(k);
	const w = windows.get(id);
	if (!w || now - w.start >= 60_000) {
		windows.set(id, { start: now, count: 1 });
		return true;
	}
	return ++w.count <= LIMITS[kind];
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
async function assets(req: Request): Promise<Response> {
	const path = new URL(req.url).pathname;
	const file = normalize(join(WEB, path === "/" ? "index.html" : path));
	if (!file.startsWith(WEB)) return new Response("not found", { status: 404 });
	try {
		return new Response(await readFile(file), { headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream" } });
	} catch {
		return new Response("not found", { status: 404 });
	}
}

/** The router answers a terminal request with this 101 once it has checked the key; the upgrade handler then bridges it. */
const terminalTargets = new WeakMap<Request, { machine: string; trace: string }>();
/** The TCP peer of each request; proxies in front of this server would need their own trusted header. */
const peers = new WeakMap<Request, string>();
const host: RouterHost = {
	dir,
	adminTokenSha256: process.env.ADMIN_TOKEN_SHA256,
	allow: async (kind, key) => allow(kind, key),
	clientAddress: (req) => peers.get(req) ?? "unknown",
	assets,
	terminal: async (machine, req, trace) => {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected a websocket", { status: 426 });
		terminalTargets.set(req, { machine, trace });
		return new Response(null, { status: 200, statusText: "switching" });
	},
};

async function respond(res: ServerResponse, r: Response): Promise<void> {
	res.writeHead(r.status, Object.fromEntries(r.headers));
	if (r.body) for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
	res.end();
}

function request(req: IncomingMessage, withBody: boolean): Request | null {
	const r = toRequest(req, withBody);
	if (r) peers.set(r, req.socket.remoteAddress ?? "unknown");
	return r;
}

const server = createServer((req, res) => {
	const r = request(req, true);
	if (!r) {
		res.writeHead(400).end();
		return;
	}
	void handle(host, r).then((out) => respond(res, out)).catch((e: unknown) => {
		log.log("request.crash", { error: String(e) }, "error");
		if (!res.headersSent) res.writeHead(500);
		res.end();
	});
});

const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has("backspin") ? "backspin" : false) });
server.on("upgrade", (req, socket, head) => {
	// Node removes its own error handler on upgrade; a reset socket would otherwise end the process.
	socket.on("error", () => socket.destroy());
	const upgrade = request(req, false);
	if (!upgrade) {
		socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
		return;
	}
	void handle(host, upgrade).then((r) => {
		const target = terminalTargets.get(upgrade);
		if (!target || r.status !== 200) {
			socket.end(`HTTP/1.1 ${r.status} ${r.statusText || "error"}\r\nconnection: close\r\n\r\n`);
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			ws.on("error", () => ws.terminate());
			const url = new URL(upgrade.url);
			// Listeners go on at once: frames sent while an old thread exits are kept for the new one.
			let term: { input(data: string | Uint8Array): void; close(): void } | null = null;
			const early: Array<string | Uint8Array> = [];
			ws.on("message", (data, isBinary) => {
				const d = isBinary ? new Uint8Array(data as Buffer) : (data as Buffer).toString();
				if (term) term.input(d);
				else early.push(d);
			});
			ws.on("close", () => term?.close());
			void threads.terminal(target.machine, target.trace, { cols: Number(url.searchParams.get("cols") ?? 80), rows: Number(url.searchParams.get("rows") ?? 24) }, {
				data: (bytes) => ws.send(bytes),
				closed: () => ws.close(1000, "shell ended"),
			}).then((t) => {
				term = t;
				for (const d of early.splice(0)) t.input(d);
				if (ws.readyState !== ws.OPEN) t.close();
			}, () => ws.close(1011, "machine unavailable"));
		});
	}).catch(() => socket.destroy());
});

/** Machines whose alarm was pending when the server stopped wake up and carry on (jobs, periodic checkpoints). */
async function resumeMachines(): Promise<void> {
	let files: string[] = [];
	try {
		files = await readdir(join(DATA, "machines"));
	} catch {
		return;
	}
	for (const f of files.filter((x) => x.endsWith(".sqlite"))) {
		const name = machineNameOf(f);
		try {
			const db = new DatabaseSync(machineDb(DATA, name), { readOnly: true });
			try {
				const pending = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'host_alarm'").get() && db.prepare("SELECT at FROM host_alarm").get();
				if (pending) threads.resume(name);
			} finally {
				db.close();
			}
		} catch (e) {
			log.log("server.resume_failed", { machine: name, error: String(e) }, "warn");
		}
	}
}

for (const sub of ["projects", "machines", "records", "packs"]) await mkdir(join(DATA, sub), { recursive: true });
await resumeMachines();
setInterval(() => void sweepShared(dir, fsPackStore(DATA), createLogger({ trace: newTraceId() })), 3_600_000).unref();
server.listen(PORT, () => log.log("server.listening", { port: PORT, data: DATA, guestNet: GUEST_NET }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void threads.stop().finally(() => process.exit(0)));
