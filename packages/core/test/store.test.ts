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
		host: "{}", kernel: "", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false, ...extra,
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

	it("records the kernel build of each checkpoint, also in databases made before the column existed", () => withSql((sql) => {
		sql.exec("CREATE TABLE manifests (id TEXT PRIMARY KEY, parent TEXT, created_ms INTEGER NOT NULL, uptime_ms INTEGER NOT NULL, reason TEXT NOT NULL, label TEXT, memory_bytes INTEGER NOT NULL, memory_chunk INTEGER NOT NULL, memory BLOB NOT NULL, disk_size INTEGER NOT NULL, disk_chunk INTEGER NOT NULL, disk_gen INTEGER NOT NULL, disk BLOB NOT NULL, host TEXT NOT NULL, bytes_new INTEGER NOT NULL, bytes_total INTEGER NOT NULL, chunks_new INTEGER NOT NULL, chunks_total INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0)");
		sql.exec("INSERT INTO manifests VALUES ('old', NULL, 1, 0, 'boot', NULL, 0, 16384, x'', 0, 65536, 0, x'', '{}', 0, 0, 0, 0, 0)");
		const s = new MachineStore(sql);
		s.putManifest(manifest("new", 2, { kernel: "0.3.0-x" }));
		expect(s.listManifests().map((m) => [m.id, m.kernel])).toEqual([["old", ""], ["new", "0.3.0-x"]]);
		expect(s.getManifest("new")?.kernel).toBe("0.3.0-x");
	}));

	it("releases pins set before pins were counted, except a user's label", () => withSql((sql) => {
		const old = new MachineStore(sql);
		old.putManifest(manifest("shared", 1, { pinned: true }));
		old.putManifest(manifest("auto", 2, { reason: "periodic", pinned: true }));
		old.putManifest(manifest("internal", 3, { label: "branch point", pinned: true }));
		old.putManifest(manifest("mine", 4, { label: "before upgrade", pinned: true }));
		old.putManifest(manifest("counted", 5));
		old.addPin("counted", "share:s1");
		sql.exec("DELETE FROM meta");
		const s = new MachineStore(sql);
		expect(s.listManifests().map((m) => [m.id, m.pinned])).toEqual([["shared", false], ["auto", false], ["internal", false], ["mine", true], ["counted", true]]);
		s.putManifest(manifest("shared later", 6, { label: "shared", pinned: true }));
		expect(new MachineStore(sql).listManifests().at(-1)?.pinned).toBe(true);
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
