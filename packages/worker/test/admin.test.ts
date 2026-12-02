import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { durableSql } from "@backspin/core/cloudflare/do-sql";
import { createLogger } from "@backspin/core/log";
import { MachineStore } from "@backspin/core/machine-store";
import { describe, expect, it } from "vitest";
import { sweepObjects } from "../src/admin.ts";
import type { Env } from "../src/env.ts";

const env = testEnv as unknown as Env;
const log = createLogger({ trace: "t" });

describe("admin object sweep", () => {
	it("keeps a diff helper that is still running and reports a stale one", async () => {
		const live = env.MACHINE.idFromName("helper/hlive"), stale = env.MACHINE.idFromName("helper/hstale");
		for (const [id, expires] of [[live, Date.now() + 60_000], [stale, Date.now() - 1]] as const)
			await runInDurableObject(env.MACHINE.get(id), async (_m: unknown, state: DurableObjectState) => {
				new MachineStore(durableSql(state.storage)).setMeta("helper_expires", String(expires));
			});
		const out = await sweepObjects(env, "t", log, [live.toString(), stale.toString()], true);
		expect(out.map((o) => o.verdict)).toEqual(["kept", "orphan"]);
	});
});
