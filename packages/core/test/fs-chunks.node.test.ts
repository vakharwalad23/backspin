import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fsChunkStore } from "../src/node/fs-chunks.ts";
import { openSqlite } from "../src/node/sqlite.ts";
import { MachineStore } from "../src/machine-store.ts";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe("node adapters", () => {
	it("filesystem chunk store round-trips and lists", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-"));
		dirs.push(dir);
		const s = fsChunkStore(dir);
		const a = "ab".padEnd(32, "0"), b = "cd".padEnd(32, "1");
		await s.put(a, new Uint8Array([1, 2]));
		await s.put(b, new Uint8Array([3]));
		expect(await s.has([a, b, "ee".padEnd(32, "2")])).toEqual(new Set([a, b]));
		expect(await s.get(a)).toEqual(new Uint8Array([1, 2]));
		const listed = [];
		for await (const e of s.list()) listed.push(e.hash);
		expect(listed.sort()).toEqual([a, b]);
		await s.delete([a]);
		expect(await s.get(a)).toBeNull();
	});

	it("sqlite file keeps state across opens", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-"));
		dirs.push(dir);
		const path = join(dir, "m.sqlite");
		new MachineStore(openSqlite(path)).setMeta("k", "v");
		expect(new MachineStore(openSqlite(path)).getMeta("k")).toBe("v");
	});
});
