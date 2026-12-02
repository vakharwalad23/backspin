import { describe, expect, it } from "vitest";
import { ShareRecordSchema, TransferRecordSchema } from "../src/records.ts";

const manifest = {
	id: "c1", parent: null, createdMs: 1, uptimeMs: 0, reason: "manual", label: null,
	memory: { bytes: 16384, chunkSize: 16384, hashes: ["a".repeat(32)] },
	disk: { size: 65536, chunkSize: 65536, gen: 1, entries: [[0, "b".repeat(32)]] },
	host: "{}", bytesNew: 0, bytesTotal: 0, chunksNew: 0, chunksTotal: 0, pinned: false,
	locations: [["a".repeat(32), `packs/${"c".repeat(32)}`, 0, 16384]],
};
const share = { id: "d".repeat(32), machine: "m0123456789ab", checkpoint: "c1", createdMs: 1, expiresMs: null, project: "p0123456789ab", manifest };

describe("R2 records", () => {
	it("accepts well-formed share and transfer records", () => {
		expect(ShareRecordSchema.safeParse(share).success).toBe(true);
		expect(TransferRecordSchema.safeParse(manifest).success).toBe(true);
		expect(TransferRecordSchema.safeParse({ id: "h1", a: manifest, b: manifest, expiresMs: 5 }).success).toBe(true);
	});

	it("rejects damaged ones", () => {
		expect(ShareRecordSchema.safeParse({ ...share, project: "../x" }).success).toBe(false);
		expect(ShareRecordSchema.safeParse({ ...share, manifest: { ...manifest, locations: [["a".repeat(32), "../etc", 0, 1]] } }).success).toBe(false);
		expect(TransferRecordSchema.safeParse({ id: "h1", a: manifest }).success).toBe(false);
	});
});
