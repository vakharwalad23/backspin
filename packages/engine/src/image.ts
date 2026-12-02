import { toHex } from "@backspin/core/hash";

/** The pinned distro image: the Alpine erofs of the unkernel release the SDK comes from. */
export const IMAGE = {
	key: "images/alpine-3.24.4-1126495fedd7c694.erofs",
	url: "https://github.com/pithings/unkernel/releases/download/v0.3.0-261130-3ef745b/alpine.erofs",
	sha256: "b7f5c84d35dbcb999a8b59e57928fc3411e5f153d7cbf8422dd8efee60da15af",
	size: 4046848,
};

/** Throws unless `bytes` are the pinned image. */
export async function verifyImage(bytes: Uint8Array): Promise<Uint8Array> {
	const sum = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));
	if (sum !== IMAGE.sha256) throw new Error(`distro image has sha256 ${sum}, expected ${IMAGE.sha256}`);
	return bytes;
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
