import { sweepPacks } from "@backspin/core/gc";
import type { Logger } from "@backspin/core/log";
import type { WireManifest } from "@backspin/core/manifest";
import type { PackStore } from "@backspin/core/storage";
import type { Directory } from "./directory.ts";
import { ShareRecordSchema, TransferRecordSchema } from "./records.ts";

const GRACE_MS = 3_600_000;

/**
 * Mark-sweep of the shared tier. Live packs are those an unexpired share or
 * an unfinished transfer (a branch still hydrating, a diff in progress)
 * points into; every other pack older than the grace period goes.
 * ponytail: reads every record per run; keep a live-set index if shares reach the thousands.
 */
export async function sweepShared(dir: Directory, packs: PackStore, log: Logger): Promise<void> {
	const now = Date.now();
	let live: Set<string>;
	try {
		live = await livePacks(dir, now, true);
	} catch (e) {
		// A record we cannot read may name packs we would delete: sweep nothing this run.
		log.log("gc.shared_skipped", { error: String(e) }, "error");
		return;
	}
	const deleted = await sweepPacks(packs, live, now, GRACE_MS, () => livePacks(dir, now, false));
	log.log("gc.shared", { live: live.size, deleted });
}

/** Packs named by unexpired shares and open transfers; `prune` also deletes the expired records. Throws on a damaged record. */
async function livePacks(dir: Directory, now: number, prune: boolean): Promise<Set<string>> {
	const live = new Set<string>();
	const add = (w: WireManifest) => {
		for (const [, pack] of w.locations ?? []) live.add(pack);
	};
	for await (const { key, value } of dir.records.list("shares/")) {
		const r = ShareRecordSchema.parse(value);
		if (r.expiresMs && now > r.expiresMs) {
			if (prune) {
				await dir.records.delete(key);
				await dir.project(r.project).removeShare(r.id).catch(() => {});
				await dir.machine(`${r.project}/${r.machine}`).unpin("cron", `share:${r.id}`).catch(() => {});
			}
			continue;
		}
		add(r.manifest);
	}
	for await (const { key, value } of dir.records.list("transfers/")) {
		const r = TransferRecordSchema.parse(value);
		if ("a" in r) {
			if (now <= r.expiresMs) [r.a, r.b].forEach(add);
			else if (prune) {
				await dir.records.delete(key);
				if (r.project && r.machine) await dir.machine(`${r.project}/${r.machine}`).unpin("cron", `diff:${r.id}`).catch(() => {});
			}
		} else add(r);
	}
	return live;
}
