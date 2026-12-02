import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fsPackStore } from "../src/node/fs-packs.ts";
import { openSqlite } from "../src/node/sqlite.ts";
import { MachineStore } from "../src/machine-store.ts";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe("node adapters", () => {
	it("filesystem pack store round-trips, reads ranges and lists", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-"));
		dirs.push(dir);
		const s = fsPackStore(dir);
		const a = `packs/${"ab".padEnd(32, "0")}`, b = `packs/${"cd".padEnd(32, "1")}`;
		await s.put(a, new Uint8Array([1, 2, 3, 4]));
		await s.put(b, new Uint8Array([5]));
		expect(await s.exists([a, b, "packs/none"])).toEqual(new Set([a, b]));
		expect(await s.get(a)).toEqual(new Uint8Array([1, 2, 3, 4]));
		expect(await s.getRange(a, 1, 2)).toEqual(new Uint8Array([2, 3]));
		const listed = [];
		for await (const e of s.list()) listed.push(e.key);
		expect(listed.sort()).toEqual([a, b]);
		await s.delete([a]);
		expect(await s.get(a)).toBeNull();
	});

	it("filesystem pack store takes the same pack from concurrent writers", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-"));
		dirs.push(dir);
		const s = fsPackStore(dir);
		const key = `packs/${"ef".padEnd(32, "2")}`;
		await Promise.all(Array.from({ length: 4 }, () => s.put(key, new Uint8Array(1 << 20).fill(9))));
		expect((await s.get(key))?.byteLength).toBe(1 << 20);
	});

	it("sqlite file keeps state across opens", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-"));
		dirs.push(dir);
		const path = join(dir, "m.sqlite");
		new MachineStore(openSqlite(path)).setMeta("k", "v");
		expect(new MachineStore(openSqlite(path)).getMeta("k")).toBe("v");
	});
});
