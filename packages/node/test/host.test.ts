import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isPrivateIPv4 } from "../src/net.ts";
import { machineDb, machineNameOf } from "../src/paths.ts";
import { fsRecords } from "../src/records.ts";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe("node host", () => {
	it("keeps guests off private, loopback and link-local addresses", () => {
		for (const ip of ["198.18.0.1", "192.0.0.8", "10.1.2.3", "127.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "not-an-ip"])
			expect(isPrivateIPv4(ip)).toBe(true);
		for (const ip of ["1.1.1.1", "151.101.194.132", "172.32.0.1", "100.128.0.1"]) expect(isPrivateIPv4(ip)).toBe(false);
	});

	it("maps machine names to one file each and back", () => {
		const f = machineDb("/d", "share/abc/def");
		expect(f).toBe("/d/machines/share~abc~def.sqlite");
		expect(machineNameOf("share~abc~def.sqlite")).toBe("share/abc/def");
	});

	it("stores, lists and deletes records, refusing keys outside its layout", async () => {
		const dir = await mkdtemp(join(tmpdir(), "backspin-node-"));
		dirs.push(dir);
		const r = fsRecords(dir);
		await r.put("shares/a1.json", { x: 1 });
		await r.put("shares/b2.json", { x: 2 });
		expect(await r.get("shares/a1.json")).toEqual({ x: 1 });
		const listed = [];
		for await (const e of r.list("shares/")) listed.push(e.key);
		expect(listed.sort()).toEqual(["shares/a1.json", "shares/b2.json"]);
		await r.delete("shares/a1.json");
		expect(await r.get("shares/a1.json")).toBeNull();
		await expect(r.put("../etc/x.json", {})).rejects.toThrow(/bad record key/);
	});
});
