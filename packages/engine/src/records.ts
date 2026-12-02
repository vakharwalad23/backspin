import { fromWire, type WireManifest } from "@backspin/core/manifest";
import { z } from "zod";

const wire = z.custom<WireManifest>((v) => {
	try {
		fromWire(v as WireManifest);
		return true;
	} catch {
		return false;
	}
}, "not a checkpoint manifest");

/** shares/<id>.json in R2. */
export const ShareRecordSchema = z.object({
	id: z.string().regex(/^[0-9a-f]{32}$/),
	machine: z.string().regex(/^m[0-9a-f]{12}$/),
	checkpoint: z.string(),
	createdMs: z.number(),
	expiresMs: z.number().nullable(),
	project: z.string().regex(/^p[0-9a-f]{12}$/),
	manifest: wire,
});

export type ShareRecord = z.infer<typeof ShareRecordSchema>;

/** transfers/<id>.json in R2: a branch or fork still hydrating (its manifest), or a diff in progress. */
export const TransferRecordSchema = z.union([
	z.object({ id: z.string(), project: z.string().optional(), machine: z.string().optional(), a: wire, b: wire, expiresMs: z.number() }),
	wire,
]);
