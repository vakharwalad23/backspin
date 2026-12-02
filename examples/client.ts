// The REST calls the examples share. BACKSPIN_URL is a deployment (default: a local Node host on
// :9090), BACKSPIN_KEY a project key (README, Quick start). Zero dependencies: Node 24 runs these files as they are.

export const BASE = (process.env.BACKSPIN_URL ?? "http://localhost:9090").replace(/\/$/, "");
const KEY = process.env.BACKSPIN_KEY ?? "";
if (!KEY.startsWith("bsk_")) {
	console.error("set BACKSPIN_KEY to a project key (bsk_...); README, Quick start shows how to make one");
	process.exit(1);
}

export interface Machine {
	id: string;
	name: string;
}

export interface Checkpoint {
	id: string;
	createdMs: number;
	reason: string;
	label: string | null;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	checkpoint: string | null;
	ms: number;
}

export interface DiffEntry {
	path: string;
	change: "added" | "removed" | "changed";
}

export interface Job {
	id: string;
	done: boolean;
	exitCode: number | null;
	log?: string;
}

export interface Share {
	id: string;
	url: string;
}

export const authHeaders = { authorization: `Bearer ${KEY}` };

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(BASE + path, {
		method,
		headers: { ...authHeaders, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data: unknown = await res.json().catch(() => null);
	if (!res.ok) {
		const error = data && typeof data === "object" && "error" in data ? String(data.error) : res.statusText;
		throw new Error(`${method} ${path}: ${res.status} ${error}`);
	}
	return data as T;
}

export const createMachine = (name: string) => api<Machine>("POST", "/v1/machines", { name });
export const deleteMachine = (id: string) => api<{ ok: boolean }>("DELETE", `/v1/machines/${id}`);

/** `checkpoint: true` takes a checkpoint just before the command runs; its id comes back in the result. */
export const run = (id: string, cmd: string, opts: { checkpoint?: boolean; stdin?: string; timeoutMs?: number } = {}) =>
	api<ExecResult>("POST", `/v1/machines/${id}/exec`, { cmd, ...opts });

export const checkpoint = (id: string, label?: string) => api<Checkpoint>("POST", `/v1/machines/${id}/checkpoints`, { label });
export const timeline = (id: string) => api<Checkpoint[]>("GET", `/v1/machines/${id}/checkpoints`);
export const rewind = (id: string, checkpointId: string) => api<{ checkpoint: string }>("POST", `/v1/machines/${id}/rewind`, { checkpoint: checkpointId });
export const branch = (id: string, checkpointId: string, name: string) => api<Machine>("POST", `/v1/machines/${id}/branch`, { checkpoint: checkpointId, name });
export const diff = (id: string, from: string, to?: string) =>
	api<{ entries: DiffEntry[]; chunksChanged: number }>("GET", `/v1/machines/${id}/diff?from=${from}${to ? `&to=${to}` : ""}`);

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Runs `step` again when the machine was reset under it (503): the platform can reset an object at
 * any time, and the machine then resumes from its latest checkpoint, so the step must be safe to repeat.
 */
export async function retryOnReset<T>(step: () => Promise<T>, tries = 3): Promise<T> {
	for (let i = 1; ; i++) {
		try {
			return await step();
		} catch (e) {
			if (i >= tries || !String(e).includes(": 503 ")) throw e;
			console.log(`  (machine was reset; repeating the step from its latest checkpoint)`);
		}
	}
}
