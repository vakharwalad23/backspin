import { withSql } from "#harness";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { collect, liveChunks, sweepPacks } from "../src/gc.ts";
import { MachineStore } from "../src/machine-store.ts";
import { ZERO_HASH, manifestHashes, type Manifest } from "../src/manifest.ts";
import { memoryPacks } from "./harness.ts";

const h = (n: number) => n.toString(16).padStart(32, "0");
const NOW = 1_800_000_000_000;

const world = fc.record({
	manifests: fc.array(fc.record({
		ageMs: fc.integer({ min: 0, max: 40 * 86_400_000 }),
		pinned: fc.boolean(),
		mem: fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 12 }),
		disk: fc.array(fc.tuple(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 40 })), { maxLength: 8 }),
	}), { minLength: 1, maxLength: 30 }),
	head: fc.array(fc.tuple(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 40 })), { maxLength: 8 }),
	strays: fc.array(fc.integer({ min: 41, max: 80 }), { maxLength: 10 }),
	keepLast: fc.integer({ min: 0, max: 10 }),
});

describe("gc", () => {
	it("never removes a chunk a surviving manifest or the live disk needs, and removes the rest", async () => {
		await fc.assert(fc.asyncProperty(world, (w) => withSql((sql) => {
			const store = new MachineStore(sql);
			const all: Manifest[] = w.manifests.map((m, i) => ({
				id: `m${String(i).padStart(3, "0")}`, parent: null, createdMs: NOW - m.ageMs, uptimeMs: 0, reason: "periodic", label: null,
				memory: { bytes: m.mem.length * 65536, chunkSize: 65536, hashes: m.mem.map((x) => (x === 0 ? ZERO_HASH : h(x))) },
				disk: { size: 1 << 30, chunkSize: 65536, gen: 1, entries: new Map(m.disk.map(([k, v]) => [k, v === 0 ? ZERO_HASH : h(v)])) },
				host: "{}", kernel: "", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: m.pinned,
			}));
			const head = new Map(w.head.map(([k, v]) => [k, v === 0 ? ZERO_HASH : h(v)]));
			const every = new Set<string>([...w.strays.map(h), ...head.values()]);
			for (const m of all) for (const x of manifestHashes(m)) every.add(x);
			every.delete(ZERO_HASH);
			for (const x of every) store.putChunk(x, new Uint8Array([1]));
			for (const m of all) store.putManifest(m);
			store.writeHead(head);
			const protect = new Set([all[0]!.id]);

			collect(store, { keepLast: w.keepLast, hourlyHours: 24, dailyDays: 30 }, NOW, protect);

			const kept = store.listManifests().map((m) => store.getManifest(m.id)!);
			expect(kept.some((m) => m.id === all[0]!.id)).toBe(true);
			for (const m of all) if (m.pinned) expect(kept.some((k) => k.id === m.id)).toBe(true);
			const present = new Set(store.chunkHashes());
			const needed = new Set<string>([...head.values()].filter((x) => x !== ZERO_HASH));
			for (const m of kept) for (const x of manifestHashes(m)) needed.add(x);
			for (const x of needed) expect(present.has(x)).toBe(true);
			for (const x of present) expect(needed.has(x)).toBe(true);
			expect(liveChunks(store)).toEqual(needed);
		})), { numRuns: 60 });
	});

	it("sweeps only unreferenced packs past the grace period", () => withSql(async () => {
		const packs = memoryPacks();
		const k = (n: number) => `packs/${h(n)}`;
		for (const n of [1, 2, 3]) await packs.put(k(n), new Uint8Array([n]));
		packs.data.get(k(3))!.uploadedMs = NOW;
		for (const n of [1, 2]) packs.data.get(k(n))!.uploadedMs = NOW - 7_200_000;
		expect(await sweepPacks(packs, new Set([k(1)]), NOW, 3_600_000)).toBe(1);
		expect([...packs.data.keys()].sort()).toEqual([k(1), k(3)]);
	}));

	it("spares a pack that became live while the sweep was listing", () => withSql(async () => {
		const packs = memoryPacks();
		const k = `packs/${h(9)}`;
		await packs.put(k, new Uint8Array([9]));
		packs.data.get(k)!.uploadedMs = NOW - 7_200_000;
		expect(await sweepPacks(packs, new Set(), NOW, 3_600_000, async () => new Set([k]))).toBe(0);
		expect(packs.data.has(k)).toBe(true);
	}));

	it("drops shared-tier locations of chunks nothing needs any more", () => withSql((sql) => {
		const store = new MachineStore(sql);
		store.putChunk(h(1), new Uint8Array([1]));
		store.writeHead(new Map([[0, h(1)]]));
		store.putRemote([[h(1), { pack: "packs/a", offset: 0, length: 1 }], [h(2), { pack: "packs/a", offset: 1, length: 1 }]]);
		collect(store, { keepLast: 1, hourlyHours: 0, dailyDays: 0 }, NOW, new Set());
		expect([...store.remoteLocations([h(1), h(2)]).keys()]).toEqual([h(1)]);
	}));
});

describe("pins", () => {
	it("keeps a checkpoint while any share or branch pins it, and lets retention drop it after", () => withSql((sql) => {
		const store = new MachineStore(sql);
		const m = (id: string, ageMs: number): Manifest => ({
			id, parent: null, createdMs: NOW - ageMs, uptimeMs: 0, reason: "periodic", label: null,
			memory: { bytes: 65536, chunkSize: 65536, hashes: [h(Number.parseInt(id.slice(1), 10) + 1)] },
			disk: { size: 1 << 30, chunkSize: 65536, gen: 1, entries: new Map() },
			host: "{}", kernel: "", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false,
		});
		for (const [id, age] of [["m1", 50 * 86_400_000], ["m2", 1000]] as const) {
			store.putManifest(m(id, age));
			store.putChunk(m(id, age).memory.hashes[0]!, new Uint8Array([1]));
		}
		store.addPin("m1", "share:a");
		store.addPin("m1", "branch:b");
		const policy = { keepLast: 1, hourlyHours: 0, dailyDays: 0 };
		expect(store.listManifests().find((x) => x.id === "m1")?.pinned).toBe(true);
		collect(store, policy, NOW, new Set());
		expect(store.getManifest("m1")).not.toBeNull();
		store.removePins("share:a");
		collect(store, policy, NOW, new Set());
		expect(store.getManifest("m1")).not.toBeNull();
		store.removePins("branch:b");
		collect(store, policy, NOW, new Set());
		expect(store.getManifest("m1")).toBeNull();
		expect(store.getChunk(h(2))).toBeNull();
	}));
});
