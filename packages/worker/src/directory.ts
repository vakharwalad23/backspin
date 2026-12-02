import type { Directory, MachineApi, ProjectApi } from "@backspin/engine/directory";
import type { Env } from "./env.ts";

/** Machines and projects are Durable Objects; records are JSON objects in R2. */
export function workerDirectory(env: Env): Directory {
	return {
		// RPC stubs carry the engine's methods; their typing only reshapes tuples in the returned values.
		machine: (name) => env.MACHINE.get(env.MACHINE.idFromName(name)) as unknown as MachineApi,
		project: (id) => env.PROJECT.get(env.PROJECT.idFromName(id)) as unknown as ProjectApi,
		records: {
			async get(key) {
				const o = await env.BLOBS.get(key);
				return o ? await o.json() : null;
			},
			async put(key, value) {
				await env.BLOBS.put(key, JSON.stringify(value));
			},
			async delete(key) {
				await env.BLOBS.delete(key);
			},
			async *list(prefix) {
				let cursor: string | undefined;
				do {
					const page = await env.BLOBS.list({ prefix, cursor });
					for (const o of page.objects) {
						const body = await env.BLOBS.get(o.key);
						if (body) yield { key: o.key, value: await body.json() };
					}
					cursor = page.truncated ? page.cursor : undefined;
				} while (cursor);
			},
		},
	};
}
