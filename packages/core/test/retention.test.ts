import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ManifestSummary } from "../src/manifest.ts";
import { selectRetained } from "../src/retention.ts";

const NOW = 1_800_000_000_000;

const summary = fc.record({
	id: fc.uuid(),
	ageMs: fc.integer({ min: 0, max: 60 * 86_400_000 }),
	pinned: fc.boolean(),
}).map(({ id, ageMs, pinned }): ManifestSummary => ({
	id, parent: null, createdMs: NOW - ageMs, uptimeMs: 0, reason: "periodic", label: null, kernel: "",
	bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned,
}));
const policy = fc.record({ keepLast: fc.integer({ min: 0, max: 20 }), hourlyHours: fc.integer({ min: 0, max: 48 }), dailyDays: fc.integer({ min: 0, max: 40 }) });

describe("selectRetained", () => {
	it("keeps pinned, protected and the newest N, and only known ids", () => {
		fc.assert(fc.property(fc.uniqueArray(summary, { selector: (m) => m.id, maxLength: 80 }), policy, (all, p) => {
			const protect = new Set(all.slice(0, 2).map((m) => m.id));
			const keep = selectRetained(all, NOW, p, protect);
			const ids = new Set(all.map((m) => m.id));
			for (const id of keep) expect(ids.has(id)).toBe(true);
			for (const m of all) if (m.pinned || protect.has(m.id)) expect(keep.has(m.id)).toBe(true);
			const newest = [...all].sort((a, b) => b.createdMs - a.createdMs).slice(0, p.keepLast);
			for (const m of newest) expect(keep.has(m.id)).toBe(true);
		}));
	});

	it("is idempotent", () => {
		fc.assert(fc.property(fc.uniqueArray(summary, { selector: (m) => m.id, maxLength: 80 }), policy, (all, p) => {
			const once = selectRetained(all, NOW, p);
			const twice = selectRetained(all.filter((m) => once.has(m.id)), NOW, p);
			expect(twice).toEqual(once);
		}));
	});

	it("keeps one per hour for the last day under a zero keepLast", () => {
		const all = Array.from({ length: 240 }, (_, i): ManifestSummary => ({
			id: `m${i}`, parent: null, createdMs: NOW - i * 6 * 60_000, uptimeMs: 0, reason: "periodic", label: null, kernel: "",
			bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false,
		}));
		const keep = selectRetained(all, NOW, { keepLast: 0, hourlyHours: 24, dailyDays: 0 });
		expect(keep.size).toBeGreaterThanOrEqual(24);
		expect(keep.size).toBeLessThanOrEqual(25);
	});
});
