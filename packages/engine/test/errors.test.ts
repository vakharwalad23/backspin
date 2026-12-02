import { describe, expect, it } from "vitest";
import { asApiError } from "../src/service.ts";

describe("api errors", () => {
	it("keeps the status a machine put in its message", () => {
		expect(asApiError(new Error("[404] no such machine"))).toMatchObject({ status: 404, message: "no such machine" });
	});

	it("turns a reset under a call into 503 that says what was lost", () => {
		for (const msg of ["Network connection lost.", "Durable Object reset because its code was updated.", "machine p1/m1 was reset", "disk failed"]) {
			const e = asApiError(new Error(msg));
			expect(e.status).toBe(503);
			expect(e.message).toMatch(/latest checkpoint/);
		}
	});
});
