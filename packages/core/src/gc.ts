import { HASH_BYTES, toHex } from "./hash.ts";
import type { MachineStore } from "./machine-store.ts";
import { ZERO_HASH } from "./manifest.ts";
import { selectRetained, type RetentionPolicy } from "./retention.ts";
import type { PackStore } from "./storage.ts";

/** Every chunk hash a stored manifest or the live disk map still needs. */
export function liveChunks(store: MachineStore, extra: Iterable<string> = []): Set<string> {
	const live = new Set<string>(extra);
	for (const { memory, disk } of store.manifestRefs()) {
		for (let off = 0; off < memory.length; off += HASH_BYTES) live.add(toHex(memory.subarray(off, off + HASH_BYTES)));
		for (let off = 4; off < disk.length; off += 4 + HASH_BYTES) live.add(toHex(disk.subarray(off, off + HASH_BYTES)));
	}
	for (const h of store.headMap().values()) live.add(h);
	live.delete(ZERO_HASH);
	return live;
}

export interface GcResult {
	manifestsDeleted: number;
	chunksDeleted: number;
	chunksKept: number;
}

/**
 * Retention then mark-sweep. Run it only between disk flushes and
 * checkpoints (the machine's op queue), so no chunk is mid-write.
 */
export function collect(store: MachineStore, policy: RetentionPolicy, nowMs: number, protect: ReadonlySet<string>): GcResult {
	const all = store.listManifests();
	const keep = selectRetained(all, nowMs, policy, protect);
	const drop = all.filter((m) => !keep.has(m.id)).map((m) => m.id);
	store.deleteManifests(drop);
	const live = liveChunks(store);
	const dead = store.chunkHashes().filter((h) => !live.has(h));
	store.deleteChunks(dead);
	store.deleteRemote({ hashesNotIn: live });
	return { manifestsDeleted: drop.length, chunksDeleted: dead.length, chunksKept: live.size };
}

/**
 * Mark-sweep over the shared tier's packs. `graceMs` spares recent uploads
 * that a transfer may not have recorded yet; `recheck` reads the live set
 * again just before deleting, for packs a new share or branch reused while
 * the sweep was listing.
 */
export async function sweepPacks(packs: PackStore, live: ReadonlySet<string>, nowMs: number, graceMs: number, recheck?: () => Promise<ReadonlySet<string>>): Promise<number> {
	let dead: string[] = [];
	for await (const { key, uploadedMs } of packs.list()) if (!live.has(key) && nowMs - uploadedMs > graceMs) dead.push(key);
	if (recheck && dead.length) {
		const now = await recheck();
		dead = dead.filter((k) => !now.has(k));
	}
	for (let i = 0; i < dead.length; i += 1000) await packs.delete(dead.slice(i, i + 1000));
	return dead.length;
}
