import { openSqlite } from "../src/node/sqlite.ts";
import type { WithSql } from "./harness.ts";

export const runtime = "node";
export const withSql: WithSql = async (fn) => fn(openSqlite(":memory:"));
