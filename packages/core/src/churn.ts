const PAGE = 4096;

/** Cheap per-page fingerprints (FNV-1a over 32-bit words) for measuring how memory changes between checkpoints. */
export function pageFingerprints(mem: Uint8Array, free?: Uint8Array | null): Uint32Array {
	const pages = Math.floor(mem.byteLength / PAGE);
	const out = new Uint32Array(pages);
	const words = new Uint32Array(mem.buffer, mem.byteOffset, pages * (PAGE / 4));
	for (let p = 0; p < pages; p++) {
		if (free && (free[p >> 3] ?? 0) & (1 << (p & 7))) continue;
		let h = 0x811c9dc5;
		for (let i = p * 1024, end = i + 1024; i < end; i++) h = Math.imul(h ^ (words[i] as number), 0x01000193);
		out[p] = h >>> 0;
	}
	return out;
}

/** How many units of each size differ between two fingerprint sets: what each chunk size would have to rewrite. */
export function churnBySize(prev: Uint32Array, next: Uint32Array, sizes: readonly number[] = [4096, 16384, 65536, 262144]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const size of sizes) {
		const per = size / PAGE;
		let changed = 0;
		for (let u = 0; u < next.length; u += per) {
			for (let p = u; p < Math.min(u + per, next.length); p++) {
				if (prev[p] !== next[p]) {
					changed++;
					break;
				}
			}
		}
		out[`${size / 1024}k`] = changed;
	}
	return out;
}
