import { openSqlite } from "@backspin/core/node/sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sqliteAlarms } from "../src/alarms.ts";

afterEach(() => vi.useRealTimers());

describe("node alarms", () => {
	it("keeps the alarm and retries when the handler throws", async () => {
		vi.useFakeTimers();
		const sql = openSqlite(":memory:");
		const seen: number[] = [];
		const alarms = sqliteAlarms(sql, async (retry) => {
			seen.push(retry);
			if (retry < 2) throw new Error("boom");
		});
		alarms.set(Date.now() + 1000);
		await vi.advanceTimersByTimeAsync(1000);
		expect(seen).toEqual([0]);
		expect(alarms.pending()).not.toBeNull();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(seen).toEqual([0, 1, 2]);
		expect(alarms.pending()).toBeNull();
	});

	it("keeps an alarm the handler set again", async () => {
		vi.useFakeTimers();
		const sql = openSqlite(":memory:");
		let fired = 0;
		const alarms = sqliteAlarms(sql, async () => {
			if (++fired === 1) alarms.set(Date.now() + 5000);
		});
		alarms.set(Date.now() + 1000);
		await vi.advanceTimersByTimeAsync(1000);
		expect(alarms.pending()).toBe(Date.now() + 5000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(fired).toBe(2);
		expect(alarms.pending()).toBeNull();
	});
});
