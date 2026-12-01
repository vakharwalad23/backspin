import { env, runInDurableObject } from "cloudflare:test";
import { durableSql } from "../src/cloudflare/do-sql.ts";
import type { WithSql } from "./harness.ts";

export const runtime = "workers";
export const withSql: WithSql = async (fn) => {
	const ns = (env as unknown as { SQLT: DurableObjectNamespace }).SQLT;
	return runInDurableObject(ns.get(ns.newUniqueId()), (_o: unknown, state: DurableObjectState) => fn(durableSql(state.storage)));
};
