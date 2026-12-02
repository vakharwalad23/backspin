import { IMAGE, verifyImage } from "@backspin/engine/image";

// The whole 4 MB image is kept per isolate: boot reads most of its metadata
// anyway, and Durable Objects sharing the isolate reuse it.
let cached: Promise<Uint8Array> | null = null;

/** The pinned distro image from R2 (`images/upload-alpine.sh` puts it there). */
export function distroBytes(bucket: R2Bucket): Promise<Uint8Array> {
	cached ??= (async () => {
		const o = await bucket.get(IMAGE.key);
		if (!o) throw new Error(`distro image ${IMAGE.key} is missing from R2 (run images/upload-alpine.sh)`);
		return verifyImage(new Uint8Array(await o.arrayBuffer()));
	})().catch((e: unknown) => {
		cached = null;
		throw e;
	});
	return cached;
}
