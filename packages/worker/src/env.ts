import type { Machine } from "./machine.ts";
import type { Project } from "./project.ts";

export interface Env {
	MACHINE: DurableObjectNamespace<Machine>;
	PROJECT: DurableObjectNamespace<Project>;
	BLOBS: R2Bucket;
	/** Per API key: 600 requests a minute. */
	API_LIMIT: RateLimit;
	/** Per client IP on the public share routes: 20 forks or terminals a minute. */
	SHARE_LIMIT: RateLimit;
	ASSETS: Fetcher;
	/** SHA-256 (hex) of the admin token that bootstraps projects (wrangler secret); the token itself is never stored. */
	ADMIN_TOKEN_SHA256?: string;
}
