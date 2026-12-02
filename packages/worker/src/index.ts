import { createLogger, newTraceId } from "@backspin/core/log";
import { handle, type RouterHost } from "@backspin/engine/router";
import { sweepShared } from "@backspin/engine/shared-gc";
import { sweepObjects } from "./admin.ts";
import { workerDirectory } from "./directory.ts";
import type { Env } from "./env.ts";
import { r2PackStore } from "./r2-packs.ts";

export { Machine } from "./machine.ts";
export { Project } from "./project.ts";

function routerHost(env: Env): RouterHost {
	const dir = workerDirectory(env);
	return {
		dir,
		adminTokenSha256: env.ADMIN_TOKEN_SHA256,
		allow: async (kind, key) => (await (kind === "key" ? env.API_LIMIT : env.SHARE_LIMIT).limit({ key })).success,
		// Cloudflare sets this header itself; a client cannot forge it.
		clientAddress: (req) => req.headers.get("cf-connecting-ip") ?? "unknown",
		assets: (req) => env.ASSETS.fetch(req),
		terminal: (machine, req, trace) => {
			const fwd = new Request(req.url, req);
			fwd.headers.set("x-trace-id", trace);
			return env.MACHINE.get(env.MACHINE.idFromName(machine)).fetch(fwd);
		},
		adminSweep: (ids, dryRun, trace, log) => sweepObjects(env, trace, log, ids, dryRun),
	};
}

export default {
	fetch: (req: Request, env: Env) => handle(routerHost(env), req),

	async scheduled(_ctl: ScheduledController, env: Env): Promise<void> {
		await sweepShared(workerDirectory(env), r2PackStore(env.BLOBS), createLogger({ trace: newTraceId() }));
	},
} satisfies ExportedHandler<Env>;
