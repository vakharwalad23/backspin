import { withSql } from "#harness";
import { describe, expect, it } from "vitest";
import { captureCheckpoint, restorableSnapshot } from "../src/checkpoint.ts";
import { ChunkSource, publishChunks } from "../src/chunks.ts";
import { MachineStore } from "../src/machine-store.ts";
import { manifestHashes } from "../src/manifest.ts";
import { memoryRemote } from "./harness.ts";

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
		const m = await captureCheckpoint(store, { memory: mem, monotonicMs: 1234.5, input: new Uint8Array([5, 6]), consoleSize: 9 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0 });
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
		const m = await captureCheckpoint(store, { memory: mem, freePages: free, monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0 });
		expect(m.chunksTotal).toBe(1);
		const dst = new Uint8Array(mem.length);
		restorableSnapshot(store, m).fillMemory(dst);
		expect(dst.subarray(0, CS).every((x) => x === 0)).toBe(true);
	}));

	it("writes only changed chunks on the next checkpoint", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const mem = guestMemory(16, 1);
		const first = await captureCheckpoint(store, { memory: mem, monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0 });
		expect(first.chunksNew).toBe(8);
		const idle = await captureCheckpoint(store, { memory: mem, monotonicMs: 1 }, disk, { reason: "periodic", parent: first.id, chunkSize: CS, monoOriginMs: 0 });
		expect(idle.chunksNew).toBe(0);
		mem[3 * CS] = 77;
		const light = await captureCheckpoint(store, { memory: mem, monotonicMs: 2 }, disk, { reason: "periodic", parent: idle.id, chunkSize: CS, monoOriginMs: 0 });
		expect(light.chunksNew).toBe(1);
		expect(light.bytesNew).toBe(CS);
	}));

	it("moves a checkpoint to another machine through the shared tier", () => withSql(async (sql) => {
		const remote = memoryRemote();
		const src = new MachineStore(sql);
		const m = await captureCheckpoint(src, { memory: guestMemory(8, 3), monotonicMs: 0 }, disk, { reason: "manual", parent: null, chunkSize: CS, monoOriginMs: 0 });
		expect(await publishChunks(src, remote, manifestHashes(m))).toBe(4);
		expect(await publishChunks(src, remote, manifestHashes(m))).toBe(0);
		await withSql(async (sql2) => {
			const dst = new MachineStore(sql2);
			dst.putManifest(m);
			const chunks = new ChunkSource(dst, remote);
			expect(await chunks.hydrate(manifestHashes(m))).toBe(4);
			const out = new Uint8Array(8 * CS);
			restorableSnapshot(dst, m).fillMemory(out);
			expect(out).toEqual(guestMemory(8, 3));
		});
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
