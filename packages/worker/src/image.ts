import { toHex } from "@backspin/core/hash";

/** The pinned distro image; `images/upload-alpine.sh` puts it in R2 under this key. */
export const IMAGE = {
	key: "images/alpine-3.24.4-1126495fedd7c694.erofs",
	sha256: "b7f5c84d35dbcb999a8b59e57928fc3411e5f153d7cbf8422dd8efee60da15af",
	size: 4046848,
};

// The whole 4 MB image is kept per isolate: boot reads most of its metadata
// anyway, and DOs sharing the isolate reuse it. Range reads if images grow.
let cached: Promise<Uint8Array> | null = null;

export function distroBytes(bucket: R2Bucket): Promise<Uint8Array> {
	cached ??= (async () => {
		const o = await bucket.get(IMAGE.key);
		if (!o) throw new Error(`distro image ${IMAGE.key} is missing from R2 (run images/upload-alpine.sh)`);
		const bytes = new Uint8Array(await o.arrayBuffer());
		const sum = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
		if (sum !== IMAGE.sha256) throw new Error(`distro image ${IMAGE.key} has sha256 ${sum}, expected ${IMAGE.sha256}`);
		return bytes;
	})().catch((e: unknown) => {
		cached = null;
		throw e;
	});
	return cached;
}

/** A read-only disk over bytes in memory, in unkernel's block device shape. */
export class ImageDisk {
	readonly readOnly = true;
	readonly flags = 1;
	readonly size: number;
	constructor(private readonly bytes: Uint8Array, private readonly identity: string) {
		this.size = Math.floor(bytes.length / 512) * 512;
	}
	read(off: number, views: Uint8Array[]): void {
		for (const v of views) {
			v.set(this.bytes.subarray(off, off + v.length));
			off += v.length;
		}
	}
	write(): never {
		throw new Error("read-only disk");
	}
	snapshotState() {
		return { name: this.identity, identity: `image ${this.identity}`, gen: 0 };
	}
	snapshotSeal() {
		return { state: this.snapshotState(), done: Promise.resolve() };
	}
}
