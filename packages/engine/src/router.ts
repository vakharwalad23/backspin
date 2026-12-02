import { createLogger, newTraceId, type Logger } from "@backspin/core/log";
import type { Directory } from "./directory.ts";
import { randomId, sha256Hex, type KeyGrant } from "./project.ts";
import { ApiError, Service, asApiError, forkName, openShareFork, readShare, type Target } from "./service.ts";

/** What the router needs from the runtime serving it (the Worker, the Node host). */
export interface RouterHost {
	readonly dir: Directory;
	/** SHA-256 (hex) of the admin token; unset disables the admin routes. */
	readonly adminTokenSha256?: string | undefined;
	/** Rate limits: false when `key` is over its limit ("key": an API key, "share": a client address on the share routes). */
	allow(kind: "key" | "share", key: string): Promise<boolean>;
	/** The client's address as this runtime can trust it (rate limits on the public share routes). */
	clientAddress(req: Request): string;
	/** The web UI's static files (and `/share.html`). */
	assets(req: Request): Promise<Response>;
	/** Opens a terminal WebSocket to the named machine (each runtime upgrades its own way). */
	terminal(machine: string, req: Request, trace: string): Promise<Response>;
	adminSweep?(ids: string[], dryRun: boolean, trace: string, log: Logger): Promise<unknown>;
}

const KEY = /^bsk_(p[0-9a-f]{12})_([0-9a-f]{48})$/;

function json(data: unknown, status = 200): Response {
	return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

/** Bearer token from the Authorization header, or from the WebSocket subprotocol list (browsers cannot set headers there). */
function bearer(req: Request): string | null {
	const h = req.headers.get("authorization");
	if (h?.startsWith("Bearer ")) return h.slice(7).trim();
	const protos = req.headers.get("sec-websocket-protocol")?.split(",").map((s) => s.trim()) ?? [];
	return protos.find((p) => p.startsWith("bsk_")) ?? null;
}

async function authenticate(host: RouterHost, req: Request, log: Logger): Promise<{ project: string; grant: KeyGrant }> {
	const m = KEY.exec(bearer(req) ?? "");
	if (m?.[1] && m[2]) {
		const grant = await host.dir.project(m[1]).verifyKey(m[2]);
		if (grant) {
			if (!(await host.allow("key", `${m[1]}/${grant.id}`))) throw new ApiError(429, "rate limited: 600 requests a minute per key");
			return { project: m[1], grant };
		}
	}
	log.log("auth.failed", { path: redact(new URL(req.url).pathname) }, "warn");
	throw new ApiError(401, "missing or invalid API key");
}

async function body(req: Request): Promise<Record<string, unknown>> {
	if (!req.headers.get("content-type")?.includes("application/json")) return {};
	const v: unknown = await req.json().catch(() => null);
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new ApiError(400, "body must be a JSON object");
	return v as Record<string, unknown>;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v ? v : undefined;
}

/** `checkpoint` id, or `at` as epoch ms or an ISO time. */
export function target(v: { checkpoint?: unknown; at?: unknown }): Target {
	const checkpoint = str(v.checkpoint);
	if (checkpoint) return { checkpoint };
	if (v.at === undefined || v.at === null || v.at === "") return {};
	const atMs = typeof v.at === "number" ? v.at : /^\d+$/.test(String(v.at)) ? Number(v.at) : Date.parse(String(v.at));
	if (!Number.isFinite(atMs)) throw new ApiError(400, "at must be epoch ms or an ISO time");
	return { atMs };
}

async function route(host: RouterHost, req: Request, trace: string, log: Logger): Promise<Response> {
	const url = new URL(req.url);
	const parts = url.pathname.split("/").filter(Boolean);
	const method = req.method;

	if (parts[0] === "s" && parts[1]) return shareRoute(host, req, trace, parts.slice(1));

	if (parts[0] === "mcp") {
		const { project, grant } = await authenticate(host, req, log);
		const { mcpHandler } = await import("./mcp.ts");
		return mcpHandler(new Service(host.dir, project, trace, log.child({ project }), grant), req);
	}

	if (parts[0] !== "v1") return host.assets(req);

	if (parts[1] === "admin" && parts[2] === "sweep-objects" && method === "POST") {
		await requireAdmin(req, host);
		if (!host.adminSweep) throw new ApiError(404, "not found");
		const b = await body(req);
		const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)) : [];
		if (!ids.length || ids.length > 500) throw new ApiError(400, "ids: 1-500 Durable Object ids (64 hex)");
		return json(await host.adminSweep(ids, b.dryRun !== false, trace, log));
	}

	if (parts[1] === "projects" && method === "POST" && parts.length === 2) {
		await requireAdmin(req, host);
		const project = `p${randomId(6)}`;
		const b = await body(req);
		const { key } = await host.dir.project(project).createKey(trace, project, str(b.label) ?? null, null);
		log.log("project.create", { project });
		return json({ project, key }, 201);
	}

	const { project, grant } = await authenticate(host, req, log);
	const svc = new Service(host.dir, project, trace, log.child({ project }), grant);
	const [, res, id, sub, subId] = parts;

	if (res === "keys") {
		if (!id && method === "GET") return json(await svc.listKeys());
		if (!id && method === "POST") {
			const b = await body(req);
			const machines = b.machines === undefined || b.machines === null ? null
				: Array.isArray(b.machines) && b.machines.every((m) => typeof m === "string") ? (b.machines as string[]) : undefined;
			if (machines === undefined) throw new ApiError(400, "machines must be a list of machine ids");
			return json(await svc.createKey(str(b.label) ?? null, machines), 201);
		}
		if (id && sub === "rotate" && method === "POST") return json(await svc.rotateKey(id));
		if (id && !sub && method === "DELETE") {
			await svc.revokeKey(id);
			return json({ ok: true });
		}
		throw new ApiError(404, "not found");
	}

	if (res === "shares" && !id && method === "GET") return json(await svc.listShares());
	if (res === "shares" && id && !sub && method === "DELETE") {
		await svc.revokeShare(id);
		return json({ ok: true });
	}
	if (res !== "machines") throw new ApiError(404, "not found");

	if (!id) {
		if (method === "GET") return json(await svc.listMachines());
		if (method === "POST") {
			const b = await body(req);
			const memoryMiB = b.memoryMiB === undefined ? undefined : Number(b.memoryMiB);
			return json(await svc.createMachine({ name: str(b.name), memoryMiB }), 201);
		}
		throw new ApiError(405, "method not allowed");
	}

	if (sub === "ports" && subId) {
		// Everything after /ports/:port/ is the guest's path, query included.
		const prefix = `/v1/machines/${id}/ports/${subId}`;
		const path = (url.pathname.slice(prefix.length) || "/") + url.search;
		return svc.httpPort(id, Number(subId), path, req);
	}

	switch (`${method} ${sub ?? ""}`) {
		case "GET ":
			return json(await svc.info(id));
		case "DELETE ":
			await svc.deleteMachine(id);
			return json({ ok: true });
		case "POST wake":
			return json(await svc.wake(id));
		case "POST restart":
			return json(await svc.restart(id));
		case "POST exec": {
			const b = await body(req);
			return json(await svc.exec(id, {
				cmd: str(b.cmd) ?? "",
				stdin: typeof b.stdin === "string" ? b.stdin : undefined,
				timeoutMs: positive(b.timeoutMs, "timeoutMs"),
				checkpoint: b.checkpoint === true,
			}));
		}
		case "GET checkpoints":
			return json(await svc.timeline(id));
		case "POST checkpoints": {
			const b = await body(req);
			return json(await svc.checkpoint(id, str(b.label) ?? null, b.analyze === true), 201);
		}
		case "POST rewind":
			return json(await svc.rewind(id, requireTarget(target(await body(req)))));
		case "POST branch": {
			const b = await body(req);
			return json(await svc.branch(id, target(b), str(b.name)), 201);
		}
		case "GET diff":
			return json(await svc.diff(id, target({ checkpoint: url.searchParams.get("from"), at: url.searchParams.get("fromAt") }),
				target({ checkpoint: url.searchParams.get("to"), at: url.searchParams.get("toAt") })));
		case "POST shares": {
			const b = await body(req);
			const ttl = positive(b.ttlMinutes, "ttlMinutes");
			const ttlMs = ttl === undefined ? null : ttl * 60_000;
			const share = await svc.share(id, target(b), ttlMs);
			return json({ ...share, url: `${url.origin}/s/${share.id}` }, 201);
		}
		case "POST jobs": {
			const b = await body(req);
			return json(await svc.startJob(id, str(b.cmd) ?? ""), 201);
		}
		case "GET jobs":
			if (!subId) return json((await svc.info(id)).jobs);
			return json(await svc.job(id, subId));
		case "POST gc":
			return json(await svc.gc(id));
		case "GET terminal":
			return host.terminal(await svc.terminalTarget(id), req, trace);
		default:
			throw new ApiError(404, "not found");
	}
}

function positive(v: unknown, name: string): number | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new ApiError(400, `${name} must be a positive number`);
	return v;
}

async function requireAdmin(req: Request, host: RouterHost): Promise<void> {
	const token = bearer(req);
	if (!host.adminTokenSha256 || !token || (await sha256Hex(token)) !== host.adminTokenSha256.toLowerCase()) throw new ApiError(401, "admin token required");
}

function requireTarget(t: Target): Target {
	if (!t.checkpoint && t.atMs === undefined) throw new ApiError(400, "give checkpoint or at");
	return t;
}

/** Public, unauthenticated: the share id is the secret. */
async function shareRoute(host: RouterHost, req: Request, trace: string, parts: string[]): Promise<Response> {
	const [shareId, sub, fork, leaf] = parts;
	if (!shareId) throw new ApiError(404, "not found");
	if (sub === "forks") {
		if (!(await host.allow("share", host.clientAddress(req)))) throw new ApiError(429, "rate limited: too many forks from this address");
	}
	if (!sub && req.method === "GET") {
		await readShare(host.dir, shareId);
		return host.assets(new Request(new URL("/share.html", req.url)));
	}
	if (sub === "info" && req.method === "GET") {
		const r = await readShare(host.dir, shareId);
		return json({ checkpoint: r.checkpoint, createdMs: r.createdMs, expiresMs: r.expiresMs, label: r.manifest.label, at: r.manifest.createdMs });
	}
	if (sub === "forks" && !fork && req.method === "POST") {
		const b = await body(req);
		const ttl = positive(b.ttlSeconds, "ttlSeconds");
		const ttlMs = ttl === undefined ? undefined : ttl * 1000;
		return json(await openShareFork(host.dir, trace, shareId, ttlMs), 201);
	}
	if (sub === "forks" && fork && leaf === "terminal") {
		await readShare(host.dir, shareId);
		return host.terminal(forkName(shareId, fork), req, trace);
	}
	throw new ApiError(404, "not found");
}

/** Share ids and fork ids in public paths are secrets: keep only a prefix. */
function redact(path: string): string {
	return path.replace(/\/(s|forks)\/([0-9a-f]{6})[0-9a-f]+/g, "/$1/$2...");
}

/** One request: routes it, gives it a trace id, and turns errors into JSON with that id. */
export async function handle(host: RouterHost, req: Request): Promise<Response> {
	const trace = req.headers.get("x-trace-id")?.slice(0, 32) || newTraceId();
	const log = createLogger({ trace });
	const t0 = Date.now();
	try {
		const res = await route(host, req, trace, log);
		if (res.status !== 101 && !res.headers.has("x-trace-id")) {
			const out = new Response(res.body, res);
			out.headers.set("x-trace-id", trace);
			return out;
		}
		return res;
	} catch (e) {
		const err = asApiError(e);
		log.log("request.error", { method: req.method, path: redact(new URL(req.url).pathname), status: err.status, error: err.message, ms: Date.now() - t0 }, err.status >= 500 ? "error" : "warn");
		return Response.json({ error: err.message, trace }, { status: err.status, headers: { "x-trace-id": trace } });
	}
}
