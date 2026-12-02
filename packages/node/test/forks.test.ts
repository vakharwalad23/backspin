import { describe, expect, it } from "vitest";
import { MachineThreads } from "../src/machines.ts";

describe("node share forks", () => {
	it("refuses a new fork once the server holds its maximum, before starting a thread", async () => {
		const threads = new MachineThreads("/nonexistent", "none", 0);
		await expect(threads.api("share/abc/0123456789abcdef01234567").init("t", {} as never)).rejects.toThrow(/^\[503\]/);
	});
});
