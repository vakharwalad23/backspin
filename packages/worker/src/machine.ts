import { DurableObject } from "cloudflare:workers";
import { durableSql } from "@backspin/core/cloudflare/do-sql";
import type { MachineHost } from "@backspin/engine/host";
import { DEFAULT_MEMORY_MIB } from "@backspin/engine/kernel";
import { MachineEngine } from "@backspin/engine/machine";
import { createLogger } from "@backspin/core/log";
import kernelModule from "unkernel/unkernel.wasm";
import { coreDevices, createKernelOn } from "unkernel/core";
import type { Env } from "./env.ts";
import { distroBytes } from "./image.ts";
import { socketsBackend } from "./net.ts";
import { r2PackStore } from "./r2-packs.ts";

function durableObjectHost(ctx: DurableObjectState, env: Env): MachineHost {
	const platform = { defaultKernel: () => kernelModule, defaultMemoryMiB: () => DEFAULT_MEMORY_MIB, devices: coreDevices };
	return {
		sql: durableSql(ctx.storage),
		packs: r2PackStore(env.BLOBS),
		kernel: kernelModule,
		putRecord: async (key, value) => void (await env.BLOBS.put(key, JSON.stringify(value))),
		deleteRecord: (key) => env.BLOBS.delete(key),
		image: () => distroBytes(env.BLOBS),
		// Interpreter only: workerd cannot compile wasm at run time.
		startKernel: (opts) => createKernelOn(platform, { jit: false, ...opts }),
		network: (onError) => socketsBackend(onError),
		setAlarm: (atMs) => ctx.storage.setAlarm(atMs),
		deleteAlarm: () => ctx.storage.deleteAlarm(),
		deleteAll: () => ctx.storage.deleteAll(),
		// An abort discards writes still in flight, which once undid deletes and sleeps: sync first.
		reset: async (reason) => {
			// An object Cloudflare already reset rejects the sync; abort anyway so its kernel stops.
			await ctx.storage.sync().catch(() => {});
			ctx.abort(reason);
			throw new Error("unreachable: aborted");
		},
	};
}

/** One machine per Durable Object; the logic is the engine's MachineEngine. */
// Workers allow random values only inside handlers, so the id is made on first use.
let isolateId: string | null = null;

export class Machine extends DurableObject<Env> {
	private readonly m: MachineEngine;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.m = new MachineEngine(durableObjectHost(ctx, env));
		// Shows when an object comes back in a new isolate (a platform reset) and whether objects share one.
		createLogger({ trace: "object" }).log("object.start", { object: ctx.id.toString().slice(0, 16), isolate: (isolateId ??= crypto.randomUUID().slice(0, 8)) });
	}

	init(...a: Parameters<MachineEngine["init"]>) { return this.m.init(...a); }
	info(...a: Parameters<MachineEngine["info"]>) { return this.m.info(...a); }
	wake(...a: Parameters<MachineEngine["wake"]>) { return this.m.wake(...a); }
	exec(...a: Parameters<MachineEngine["exec"]>) { return this.m.exec(...a); }
	checkpoint(...a: Parameters<MachineEngine["checkpoint"]>) { return this.m.checkpoint(...a); }
	timeline(...a: Parameters<MachineEngine["timeline"]>) { return this.m.timeline(...a); }
	resolve(...a: Parameters<MachineEngine["resolve"]>) { return this.m.resolve(...a); }
	rewind(...a: Parameters<MachineEngine["rewind"]>) { return this.m.rewind(...a); }
	restart(...a: Parameters<MachineEngine["restart"]>) { return this.m.restart(...a); }
	exportCheckpoint(...a: Parameters<MachineEngine["exportCheckpoint"]>) { return this.m.exportCheckpoint(...a); }
	unpin(...a: Parameters<MachineEngine["unpin"]>) { return this.m.unpin(...a); }
	startJob(...a: Parameters<MachineEngine["startJob"]>) { return this.m.startJob(...a); }
	job(...a: Parameters<MachineEngine["job"]>) { return this.m.job(...a); }
	httpPort(...a: Parameters<MachineEngine["httpPort"]>) { return this.m.httpPort(...a); }
	diffDisks(...a: Parameters<MachineEngine["diffDisks"]>) { return this.m.diffDisks(...a); }
	adminInfo(...a: Parameters<MachineEngine["adminInfo"]>) { return this.m.adminInfo(...a); }
	destroy(...a: Parameters<MachineEngine["destroy"]>) { return this.m.destroy(...a); }
	wipe(...a: Parameters<MachineEngine["wipe"]>) { return this.m.wipe(...a); }
	runGc(...a: Parameters<MachineEngine["runGc"]>) { return this.m.runGc(...a); }

	/** The terminal WebSocket: workerd hands binary frames over as Blobs, so input is chained to keep its order. */
	override async fetch(req: Request): Promise<Response> {
		if (req.headers.get("upgrade") !== "websocket") return new Response("expected a websocket", { status: 426 });
		const pair = new WebSocketPair();
		const ws = pair[1];
		ws.accept();
		const url = new URL(req.url);
		let input: Promise<unknown> = Promise.resolve();
		await this.m.terminal(req.headers.get("x-trace-id") ?? "terminal", {
			send: (data) => ws.send(data),
			close: (code, reason) => ws.close(code, reason),
			onMessage: (fn) => ws.addEventListener("message", (ev) => {
				const data: unknown = ev.data;
				input = input.then(async () => fn(typeof data === "string" ? data : data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data as ArrayBuffer))).catch(() => {});
			}),
			onClose: (fn) => ws.addEventListener("close", fn),
		}, { cols: Number(url.searchParams.get("cols") ?? 80), rows: Number(url.searchParams.get("rows") ?? 24) });
		const protocol = req.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
		return new Response(null, { status: 101, webSocket: pair[0], headers: protocol ? { "sec-websocket-protocol": protocol } : {} });
	}

	override async alarm(info?: AlarmInvocationInfo): Promise<void> {
		await this.m.alarm(info?.retryCount ?? 0);
	}
}
