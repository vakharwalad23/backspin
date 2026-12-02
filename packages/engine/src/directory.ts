import type { MachineEngine } from "./machine.ts";
import type { ProjectStore } from "./project.ts";

/** Every method of T, as it looks across an RPC boundary: async. */
export type Remote<T> = {
	[K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export type MachineApi = Remote<Pick<MachineEngine,
	"init" | "info" | "wake" | "exec" | "checkpoint" | "timeline" | "resolve" | "rewind" | "restart" | "exportCheckpoint"
	| "unpin" | "startJob" | "job" | "httpPort" | "diffDisks" | "adminInfo" | "destroy" | "wipe" | "runGc">>;

export type ProjectApi = Remote<Pick<ProjectStore,
	"createKey" | "verifyKey" | "listKeys" | "rotateKey" | "revokeKey" | "addMachine" | "removeMachine" | "getMachine"
	| "hasMachine" | "listMachines" | "addShare" | "getShare" | "listShares" | "removeShare">>;

/** JSON records in the shared store: `shares/<id>.json`, `transfers/<id>.json`. */
export interface Records {
	get(key: string): Promise<unknown>;
	put(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<void>;
	list(prefix: string): AsyncIterable<{ key: string; value: unknown }>;
}

/**
 * How the service reaches machines, projects and shared records. Machine
 * names: `<project>/<machine>`, `share/<share>/<fork>`, `helper/<id>`.
 */
export interface Directory {
	machine(name: string): MachineApi;
	project(id: string): ProjectApi;
	readonly records: Records;
}
