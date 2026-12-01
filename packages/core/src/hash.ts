// 128-bit truncated SHA-256: WebCrypto is native in workerd and Node, and
// 2^64 chunks before a likely collision is far beyond any machine's history.
export const HASH_BYTES = 16;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function toHex(b: Uint8Array): string {
	let s = "";
	for (const x of b) s += HEX[x];
	return s;
}

export function fromHex(s: string): Uint8Array {
	const out = new Uint8Array(s.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
	return out;
}

export async function hashChunk(data: Uint8Array): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
	return toHex(new Uint8Array(d, 0, HASH_BYTES));
}

export function isZero(b: Uint8Array): boolean {
	if (b.byteOffset % 4 === 0 && b.byteLength % 4 === 0) {
		const w = new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
		for (let i = 0; i < w.length; i++) if (w[i] !== 0) return false;
		return true;
	}
	for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
	return true;
}
