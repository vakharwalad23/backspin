import { withSql } from "#harness";
import { describe, expect, it } from "vitest";
import { MachineStore } from "../src/machine-store.ts";
import { ZERO_HASH, type Manifest } from "../src/manifest.ts";

const h = (n: number) => n.toString(16).padStart(32, "0");

function manifest(id: string, createdMs: number, extra: Partial<Manifest> = {}): Manifest {
	return {
		id, parent: null, createdMs, uptimeMs: 1, reason: "manual", label: null,
		memory: { bytes: 4 * 65536, chunkSize: 65536, hashes: [h(1), ZERO_HASH, h(2), h(1)] },
		disk: { size: 1 << 30, chunkSize: 65536, gen: 3, entries: new Map([[7, h(3)], [1000, ZERO_HASH]]) },
		host: "{}", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false, ...extra,
	};
}

describe("MachineStore", () => {
	it("tells whether a database already holds a machine, without creating one", () => withSql((sql) => {
		expect(MachineStore.exists(sql)).toBe(false);
		expect(sql.exec("SELECT name FROM sqlite_master").length).toBe(0);
		new MachineStore(sql);
		expect(MachineStore.exists(sql)).toBe(true);
	}));

	it("stores chunks once and counts writes", () => withSql((sql) => {
		const s = new MachineStore(sql);
		expect(s.putChunk(h(1), new Uint8Array([1, 2, 3]))).toBe(true);
		expect(s.putChunk(h(1), new Uint8Array([1, 2, 3]))).toBe(false);
		expect(s.getChunk(h(1))).toEqual(new Uint8Array([1, 2, 3]));
		expect(s.getChunk(h(9))).toBeNull();
		expect(s.hasChunks([h(1), h(9)])).toEqual(new Set([h(1)]));
		expect(s.stats.chunksWritten).toBe(1);
	}));

	it("round-trips manifests and finds the newest at or before a time", () => withSql((sql) => {
		const s = new MachineStore(sql);
		s.putManifest(manifest("a", 100));
		s.putManifest(manifest("b", 200, { reason: "exec", label: "x", pinned: true }));
		const b = s.getManifest("b");
		expect(b?.memory.hashes).toEqual([h(1), ZERO_HASH, h(2), h(1)]);
		expect(b?.disk.entries).toEqual(new Map([[7, h(3)], [1000, ZERO_HASH]]));
		expect(b?.pinned).toBe(true);
		expect(s.listManifests().map((m) => m.id)).toEqual(["a", "b"]);
		expect(s.manifestAtOrBefore(150)?.id).toBe("a");
		expect(s.manifestAtOrBefore(200)?.id).toBe("b");
		expect(s.manifestAtOrBefore(50)).toBeNull();
	}));

	it("keeps the live disk map and a growing generation", () => withSql((sql) => {
		const s = new MachineStore(sql);
		s.writeHead(new Map([[1, h(1)], [2, h(2)]]));
		s.writeHead(new Map([[2, h(5)]]));
		expect(s.headMap()).toEqual(new Map([[1, h(1)], [2, h(5)]]));
		s.replaceHead(new Map([[9, h(9)]]));
		expect(s.headMap()).toEqual(new Map([[9, h(9)]]));
		expect(s.nextGen()).toBe(1);
		expect(s.nextGen(10)).toBe(11);
		expect(s.nextGen()).toBe(12);
	}));

	it("chunks larger than one SQLite page survive", () => withSql((sql) => {
		const s = new MachineStore(sql);
		const big = new Uint8Array(1 << 20).map((_, i) => i * 7);
		s.putChunk(h(4), big);
		expect(s.getChunk(h(4))).toEqual(big);
	}));
});
