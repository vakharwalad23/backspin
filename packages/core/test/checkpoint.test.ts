import { withSql } from "#harness";
import { describe, expect, it } from "vitest";
import { captureCheckpoint, restorableSnapshot } from "../src/checkpoint.ts";
import { ChunkSource, publishChunks } from "../src/chunks.ts";
import { MachineStore } from "../src/machine-store.ts";
import { fromWire, manifestHashes, toWire, wireLocations, type WireManifest } from "../src/manifest.ts";
import { memoryPacks } from "./harness.ts";

const CS = 65536;
const disk = { size: 16 * CS, chunkSize: CS, gen: 4, map: new Map<number, string>() };

function guestMemory(chunks: number, seed: number): Uint8Array {
	const m = new Uint8Array(chunks * CS);
	for (let c = 0; c < chunks; c += 2) m.fill((c + seed) & 0xff || 1, c * CS, c * CS + 1000);
	return m;
}

describe("checkpoint", () => {
	it("restores the exact memory and host values", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const mem = guestMemory(16, 1);
		const m = await captureCheckpoint(store, { memory: mem, monotonicMs: 1234.5, input: new Uint8Array([5, 6]), consoleSize: 9 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		const snap = restorableSnapshot(store, store.getManifest(m.id)!);
		const dst = new Uint8Array(mem.length).fill(0xaa);
		snap.fillMemory(dst);
		expect(dst).toEqual(mem);
		expect(snap.memoryBytes).toBe(mem.length);
		expect(snap.input).toEqual(new Uint8Array([5, 6]));
		expect(snap.consoleSize).toBe(9);
		expect(m.uptimeMs).toBe(1235);
	}));

	it("zeroes free pages so they cost nothing", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const mem = new Uint8Array(2 * CS).fill(9);
		const free = new Uint8Array(4).fill(0xff);
		free[2] = 0;
		const m = await captureCheckpoint(store, { memory: mem, freePages: free, monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		expect(m.chunksTotal).toBe(1);
		const dst = new Uint8Array(mem.length);
		restorableSnapshot(store, m).fillMemory(dst);
		expect(dst.subarray(0, CS).every((x) => x === 0)).toBe(true);
	}));

	it("writes only changed chunks on the next checkpoint", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const mem = guestMemory(16, 1);
		const first = await captureCheckpoint(store, { memory: mem, monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		expect(first.chunksNew).toBe(8);
		const idle = await captureCheckpoint(store, { memory: mem, monotonicMs: 1 }, disk, { reason: "periodic", parent: first.id, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		expect(idle.chunksNew).toBe(0);
		mem[3 * CS] = 77;
		const light = await captureCheckpoint(store, { memory: mem, monotonicMs: 2 }, disk, { reason: "periodic", parent: idle.id, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		expect(light.chunksNew).toBe(1);
		expect(light.bytesNew).toBe(CS);
	}));

	it("moves a checkpoint to another machine through packs in the shared tier", () => withSql(async (sql) => {
		const packs = memoryPacks();
		const src = new MachineStore(sql);
		const m = await captureCheckpoint(src, { memory: guestMemory(8, 3), monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		const first = await publishChunks(src, packs, manifestHashes(m), 2 * CS);
		expect(first.packsWritten).toBe(2);
		expect(first.locations.size).toBe(4);
		expect((await publishChunks(src, packs, manifestHashes(m), 2 * CS)).packsWritten).toBe(0);
		const wire = toWire(m, first.locations);
		const [one] = [...manifestHashes(m)];
		const expected = src.getChunk(one!);
		await withSql(async (sql2) => {
			const dst = new MachineStore(sql2);
			const back = fromWire(wire);
			dst.putManifest(back);
			dst.putRemote(wireLocations(wire));
			const chunks = new ChunkSource(dst, packs);
			expect(await chunks.get(one!)).toEqual(expected);
			expect(await chunks.hydrate(manifestHashes(back))).toBe(3);
			const out = new Uint8Array(8 * CS);
			restorableSnapshot(dst, back).fillMemory(out);
			expect(out).toEqual(guestMemory(8, 3));
		});
	}));

	it("republishes chunks whose pack was swept from the shared tier", () => withSql(async (sql) => {
		const packs = memoryPacks();
		const src = new MachineStore(sql);
		const m = await captureCheckpoint(src, { memory: guestMemory(4, 5), monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0, kernel: "test" });
		await publishChunks(src, packs, manifestHashes(m));
		packs.data.clear();
		const again = await publishChunks(src, packs, manifestHashes(m));
		expect(again.packsWritten).toBe(1);
		for (const l of again.locations.values()) expect(packs.data.has(l.pack)).toBe(true);
	}));
});

describe("churn", () => {
	it("counts changed units per chunk size", async () => {
		const { pageFingerprints, churnBySize } = await import("../src/churn.ts");
		const mem = new Uint8Array(64 * 4096);
		const a = pageFingerprints(mem);
		mem[5 * 4096] = 1;
		mem[40 * 4096 + 7] = 1;
		const b = pageFingerprints(mem);
		expect(churnBySize(a, b)).toEqual({ "4k": 2, "16k": 2, "64k": 2, "256k": 1 });
		expect(churnBySize(b, b)["4k"]).toBe(0);
	});
});

describe("wire manifests from before kernel versions", () => {
	it("reads a manifest without a kernel field as an unknown build", () => {
		const old = {
			id: "c1", parent: null, createdMs: 1, uptimeMs: 0, reason: "manual", label: null,
			memory: { bytes: 16384, chunkSize: 16384, hashes: ["a".repeat(32)] },
			disk: { size: 65536, chunkSize: 65536, gen: 1, entries: [] },
			host: "{}", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false,
		} as unknown as WireManifest;
		expect(fromWire(old).kernel).toBe("");
	});
});
