import { sweepPacks } from "@backspin/core/gc";
import type { Logger } from "@backspin/core/log";
import type { WireManifest } from "@backspin/core/manifest";
import type { Env } from "./env.ts";
import { r2PackStore } from "./r2-packs.ts";
import { ShareRecordSchema, TransferRecordSchema } from "./records.ts";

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
 * Mark-sweep of the shared tier. Live packs are those an unexpired share or
 * an unfinished transfer (a branch still hydrating, a diff in progress)
 * points into; every other pack older than the grace period goes.
 * ponytail: reads every record per run; keep a live-set index if shares reach the thousands.
 */
export async function sweepShared(env: Env, log: Logger): Promise<void> {
	const now = Date.now();
	let live: Set<string>;
	try {
		live = await livePacks(env, now, true);
	} catch (e) {
		// A record we cannot read may name packs we would delete: sweep nothing this run.
		log.log("gc.shared_skipped", { error: String(e) }, "error");
		return;
	}
	const deleted = await sweepPacks(r2PackStore(env.BLOBS), live, now, GRACE_MS, () => livePacks(env, now, false));
	log.log("gc.shared", { live: live.size, deleted });
}

/** Packs named by unexpired shares and open transfers; `prune` also deletes the expired records. Throws on a damaged record. */
async function livePacks(env: Env, now: number, prune: boolean): Promise<Set<string>> {
	const live = new Set<string>();
	const add = (w: WireManifest) => {
		for (const [, pack] of w.locations ?? []) live.add(pack);
	};
	for await (const { key, value } of records(env.BLOBS, "shares/")) {
		const r = ShareRecordSchema.parse(value);
		if (r.expiresMs && now > r.expiresMs) {
			if (prune) {
				await env.BLOBS.delete(key);
				await env.PROJECT.get(env.PROJECT.idFromName(r.project)).removeShare(r.id).catch(() => {});
				await env.MACHINE.get(env.MACHINE.idFromName(`${r.project}/${r.machine}`)).unpin("cron", `share:${r.id}`).catch(() => {});
			}
			continue;
		}
		add(r.manifest);
	}
	for await (const { key, value } of records(env.BLOBS, "transfers/")) {
		const r = TransferRecordSchema.parse(value);
		if ("a" in r) {
			if (now <= r.expiresMs) [r.a, r.b].forEach(add);
			else if (prune) await env.BLOBS.delete(key);
		} else add(r);
	}
	return live;
}
