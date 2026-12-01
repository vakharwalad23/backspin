import type { Machine } from "./machine.ts";
import type { Project } from "./project.ts";

export interface Env {
	MACHINE: DurableObjectNamespace<Machine>;
	PROJECT: DurableObjectNamespace<Project>;
	BLOBS: R2Bucket;
	ASSETS: Fetcher;
	/** Bootstraps projects (wrangler secret). */
	ADMIN_TOKEN?: string;
}
