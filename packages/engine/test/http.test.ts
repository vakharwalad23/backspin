import { describe, expect, it } from "vitest";
import { target } from "../src/router.ts";
import { asApiError, isResetError } from "../src/service.ts";

describe("request parsing", () => {
	it("reads a checkpoint id, epoch ms or an ISO time", () => {
		expect(target({ checkpoint: "c1" })).toEqual({ checkpoint: "c1" });
		expect(target({ at: 1700000000000 })).toEqual({ atMs: 1700000000000 });
		expect(target({ at: "1700000000000" })).toEqual({ atMs: 1700000000000 });
		expect(target({ at: "2026-12-01T00:00:00Z" })).toEqual({ atMs: Date.parse("2026-12-01T00:00:00Z") });
		expect(target({})).toEqual({});
		expect(() => target({ at: "yesterday-ish" })).toThrow(/epoch ms or an ISO time/);
	});

	it("recovers the status a Durable Object put in an RPC error message", () => {
		expect(asApiError(new Error("[404] no such checkpoint"))).toMatchObject({ status: 404, message: "no such checkpoint" });
		expect(asApiError(new Error("boom"))).toMatchObject({ status: 500, message: "boom" });
	});

	it("recognises a Durable Object reset as worth one retry", () => {
		expect(isResetError(new Error("Durable Object's isolate exceeded its memory limit and was reset."))).toBe(true);
		expect(isResetError(new Error("Durable Object reset because its code was updated."))).toBe(true);
		expect(isResetError(new Error("Network connection lost."))).toBe(true);
		expect(isResetError(new Error("[404] no such machine"))).toBe(false);
	});
});
