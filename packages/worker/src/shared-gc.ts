import { sweepRemote } from "@backspin/core/gc";
import type { Logger } from "@backspin/core/log";
import { fromWire, manifestHashes, type WireManifest } from "@backspin/core/manifest";
import type { Env } from "./env.ts";
import { r2ChunkStore } from "./r2-chunks.ts";

const GRACE_MS = 3_600_000;

async function* records(bucket: R2Bucket, prefix: string): AsyncGenerator<{ key: string; value: unknown }> {
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor });
		for (const o of page.objects) {
			const body = await bucket.get(o.key);
			if (body) yield { key: o.key, value: await body.json() };
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/**
 * Mark-sweep of the shared chunk tier. Live chunks are those named by an
 * unexpired share or an unfinished transfer (a branch still hydrating, a
 * diff in progress); everything else older than the grace period goes.
 * ponytail: reads every record per run; keep a live-set index if shares reach the thousands.
 */
export async function sweepShared(env: Env, log: Logger): Promise<void> {
	const now = Date.now();
	const live = new Set<string>();
	const add = (w: WireManifest) => {
		for (const h of manifestHashes(fromWire(w))) live.add(h);
	};
	for await (const { key, value } of records(env.BLOBS, "shares/")) {
		const r = value as { expiresMs: number | null; manifest: WireManifest };
		if (r.expiresMs && now > r.expiresMs) {
			await env.BLOBS.delete(key);
			continue;
		}
		add(r.manifest);
	}
	for await (const { key, value } of records(env.BLOBS, "transfers/")) {
		const r = value as WireManifest | { a: WireManifest; b: WireManifest; expiresMs: number };
		if ("a" in r) {
			if (now > r.expiresMs) await env.BLOBS.delete(key);
			else [r.a, r.b].forEach(add);
		} else add(r);
	}
	const deleted = await sweepRemote(r2ChunkStore(env.BLOBS), live, now, GRACE_MS);
	log.log("gc.shared", { live: live.size, deleted });
}
