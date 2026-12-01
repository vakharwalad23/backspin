import { describe, expect, it } from "vitest";
import { loadConfig, moment } from "../src/cli.ts";

describe("cli", () => {
	it("turns a checkpoint or a time into the API's moment", () => {
		expect(moment("c1", undefined)).toEqual({ checkpoint: "c1" });
		expect(moment(undefined, "1700000000000")).toEqual({ at: 1700000000000 });
		expect(moment(undefined, "2026-12-01T10:00:00Z")).toEqual({ at: "2026-12-01T10:00:00Z" });
		expect(moment(undefined, undefined)).toEqual({});
		expect(() => moment(undefined, "soon")).toThrow(/not a time/);
	});

	it("prefers the environment and trims the URL", () => {
		expect(loadConfig({ BACKSPIN_URL: "https://x.dev/", BACKSPIN_KEY: "bsk_a_b" })).toEqual({ url: "https://x.dev", key: "bsk_a_b" });
	});
});
