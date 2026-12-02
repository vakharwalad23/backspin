import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import type { Project } from "../src/project.ts";

const env = testEnv as unknown as Env;

const project = "p0123456789ab";
const stub = () => env.PROJECT.get(env.PROJECT.idFromName(project));
const secret = (key: string) => key.split("_")[2] ?? "";

describe("project keys", () => {
	it("issues, scopes, rotates and revokes keys", async () => {
		await runInDurableObject(stub(), async (p: Project) => {
			const full = await p.createKey("t", project, "admin", null);
			const scoped = await p.createKey("t", project, "ci", ["m0123456789ab"]);
			expect(await p.verifyKey(secret(full.key))).toEqual({ id: full.id, machines: null });
			expect(await p.verifyKey(secret(scoped.key))).toEqual({ id: scoped.id, machines: ["m0123456789ab"] });
			expect(p.listKeys().map((k) => [k.label, k.machines])).toEqual([["admin", null], ["ci", ["m0123456789ab"]]]);

			const rotated = await p.rotateKey("t", project, scoped.id);
			expect(rotated?.id).toBe(scoped.id);
			expect(await p.verifyKey(secret(scoped.key))).toBeNull();
			expect(await p.verifyKey(secret(rotated?.key ?? ""))).toEqual({ id: scoped.id, machines: ["m0123456789ab"] });

			expect(p.revokeKey("t", project, scoped.id)).toBe(true);
			expect(await p.verifyKey(secret(rotated?.key ?? ""))).toBeNull();
			expect(p.revokeKey("t", project, scoped.id)).toBe(false);
		});
	});

	it("treats a damaged scope as no machines, never as the whole project", async () => {
		await runInDurableObject(env.PROJECT.get(env.PROJECT.idFromName("p00000000000a")), async (p: Project, state: DurableObjectState) => {
			const k = await p.createKey("t", "p00000000000a", "ci", ["m0123456789ab"]);
			state.storage.sql.exec("UPDATE keys SET machines = 'not json' WHERE id = ?", k.id);
			expect(await p.verifyKey(secret(k.key))).toEqual({ id: k.id, machines: [] });
		});
	});

	it("answers no for a project that was never created, without creating it", async () => {
		const other = env.PROJECT.get(env.PROJECT.idFromName("pffffffffffff"));
		await runInDurableObject(other, async (p: Project, state: DurableObjectState) => {
			expect(await p.verifyKey("00")).toBeNull();
			expect(state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
		});
	});
});
