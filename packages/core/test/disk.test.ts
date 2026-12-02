import { withSql } from "#harness";
import { describe, expect, it } from "vitest";
import { ChunkSource } from "../src/chunks.ts";
import { ChunkedDisk, sparseTemplate } from "../src/disk.ts";
import { MachineStore } from "../src/machine-store.ts";

const CS = 65536;

function open(store: MachineStore, map = store.headMap(), gen = 0) {
	const template = sparseTemplate(new Map([[0, new Uint8Array(4096).fill(7)]]), 4096, CS);
	return new ChunkedDisk({ name: "data", identity: "data", size: 64 * CS, chunkSize: CS, template, store, chunks: new ChunkSource(store), map, gen });
}

function read(d: ChunkedDisk, off: number, len: number): Promise<Uint8Array> {
	const out = new Uint8Array(len);
	return Promise.resolve(d.read(off, [out])).then(() => out);
}

describe("ChunkedDisk", () => {
	it("reads the template where nothing was written", () => withSql(async (sql) => {
		const d = open(new MachineStore(sql));
		expect((await read(d, 0, 8))[0]).toBe(7);
		expect((await read(d, 4096, 8))[0]).toBe(0);
	}));

	it("writes across chunk boundaries and scattered views", () => withSql(async (sql) => {
		const d = open(new MachineStore(sql));
		const a = new Uint8Array(100).fill(1), b = new Uint8Array(100).fill(2);
		await d.write(CS - 100, [a, b]);
		const back = await read(d, CS - 100, 200);
		expect(back.subarray(0, 100).every((x) => x === 1)).toBe(true);
		expect(back.subarray(100).every((x) => x === 2)).toBe(true);
		const v1 = new Uint8Array(150), v2 = new Uint8Array(50);
		await d.read(CS - 100, [v1, v2]);
		expect(v1[99]).toBe(1);
		expect(v1[100]).toBe(2);
		expect(v2[49]).toBe(2);
	}));

	it("persists on flush and reopens from the stored map", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = open(store);
		await d.write(3 * CS + 5, [new Uint8Array([9, 9, 9])]);
		await d.write(10 * CS, [new Uint8Array(CS)]);
		await d.flush();
		expect(store.headMap().size).toBe(2);
		const again = open(store);
		expect([...(await read(again, 3 * CS + 4, 5))]).toEqual([0, 9, 9, 9, 0]);
		expect(store.chunkTotals().count).toBe(1);
	}));

	it("dedupes identical chunks", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = open(store);
		const page = new Uint8Array(CS).fill(3);
		for (let i = 0; i < 5; i++) await d.write(i * CS, [page]);
		await d.flush();
		expect(store.chunkTotals().count).toBe(1);
	}));

	it("starts a new generation on the first write after a seal", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = open(store);
		const g0 = d.gen;
		await d.write(0, [new Uint8Array([1])]);
		const g1 = d.gen;
		expect(g1).toBeGreaterThan(g0);
		await d.write(1, [new Uint8Array([1])]);
		expect(d.gen).toBe(g1);
		const { state, done } = d.snapshotSeal();
		await done;
		expect(state.gen).toBe(g1);
		await d.write(2, [new Uint8Array([1])]);
		expect(d.gen).toBeGreaterThan(g1);
	}));

	it("keeps content written during a flush", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = open(store);
		await d.write(0, [new Uint8Array([1])]);
		const f = d.flush();
		await d.write(1, [new Uint8Array([2])]);
		await f;
		expect([...(await read(d, 0, 2))]).toEqual([1, 2]);
		await d.flush();
		expect([...(await read(open(store), 0, 2))]).toEqual([1, 2]);
	}));

	it("signals flush completion by sequence", () => withSql(async (sql) => {
		const d = open(new MachineStore(sql));
		const mark = d.flushSeq;
		const waited = d.whenFlushed(mark);
		await d.write(0, [new Uint8Array([1])]);
		await d.flush();
		await waited;
		expect(d.flushSeq).toBe(mark + 1);
	}));

	it("discard reads back as zeros", () => withSql(async (sql) => {
		const d = open(new MachineStore(sql));
		await d.discard(0, 4096);
		expect((await read(d, 0, 4))[0]).toBe(0);
	}));

	it("refuses writes when read-only", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = new ChunkedDisk({ name: "ro", identity: "ro", size: CS, chunkSize: CS, template: () => null, store, chunks: new ChunkSource(store), map: new Map(), gen: 0, readOnly: true });
		expect(() => d.write(0, [new Uint8Array(1)])).toThrow(/read-only/);
	}));
});

describe("ChunkedDisk with lazily pulled chunks", () => {
	it("keeps a write that landed while another write waited for the shared tier", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const remoteChunk = new Uint8Array(CS).fill(5);
		const h6 = "6".repeat(32), h7 = "7".repeat(32);
		const gates = new Map<string, (v: Uint8Array) => void>();
		const pending = new Map<string, Promise<Uint8Array>>();
		const lazy = {
			get: (h: string) => store.getChunk(h) ?? pending.get(h) ?? pending.set(h, new Promise<Uint8Array>((r) => gates.set(h, r))).get(h),
		} as unknown as ChunkSource;
		const d = new ChunkedDisk({ name: "data", identity: "data", size: 64 * CS, chunkSize: CS, template: () => null, store, chunks: lazy, map: new Map([[6, h6], [7, h7]]), gen: 0 });
		const a = d.write(7 * CS - 10, [new Uint8Array(20).fill(1)]);
		const b = d.write(7 * CS + 100, [new Uint8Array(10).fill(2)]);
		gates.get(h7)?.(remoteChunk);
		await b;
		await d.flush();
		gates.get(h6)?.(remoteChunk);
		await a;
		await d.flush();
		const out = new Uint8Array(CS);
		await d.read(7 * CS, [out]);
		expect(out[100]).toBe(2);
		expect(out[0]).toBe(1);
	}));

	it("discards a whole disk without allocating its size", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = new ChunkedDisk({ name: "data", identity: "data", size: 1 << 30, chunkSize: CS, template: () => new Uint8Array(CS).fill(9), store, chunks: new ChunkSource(store), map: new Map(), gen: 0 });
		await d.discard(0, 1 << 30);
		await d.flush();
		const out = new Uint8Array(8);
		await d.read(12345 * CS, [out]);
		expect([...out]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		expect(store.headMap().size).toBe((1 << 30) / CS);
		expect(store.chunkTotals().count).toBe(0);
	}));

	it("keeps flushing after one flush failed", () => withSql(async (sql) => {
		const store = new MachineStore(sql);
		const d = open(store);
		const real = store.writeHead.bind(store);
		let fail = true;
		store.writeHead = (c) => {
			if (fail) throw new Error("disk full");
			real(c);
		};
		await d.write(0, [new Uint8Array([1])]);
		await expect(d.flush()).rejects.toThrow(/disk full/);
		fail = false;
		await d.write(CS, [new Uint8Array([2])]);
		await d.flush();
		expect(store.headMap().size).toBe(2);
		const back = new Uint8Array(1);
		await open(store).read(0, [back]);
		expect(back[0]).toBe(1);
	}));
});
