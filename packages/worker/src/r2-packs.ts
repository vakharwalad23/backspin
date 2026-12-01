import type { PackStore } from "@backspin/core/storage";

/** R2 occasionally answers a write with a retryable internal error (10001); three tries with backoff. */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (e) {
			if (attempt >= 2) throw e;
			await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
		}
	}
}

/** The shared tier in R2: immutable packs of chunks under `packs/<hash>`. */
export function r2PackStore(bucket: R2Bucket): PackStore {
	return {
		async put(key, data) {
			await retry(() => bucket.put(key, data));
		},
		async get(key) {
			const o = await retry(() => bucket.get(key));
			return o ? new Uint8Array(await o.arrayBuffer()) : null;
		},
		async getRange(key, offset, length) {
			const o = await retry(() => bucket.get(key, { range: { offset, length } }));
			return o ? new Uint8Array(await o.arrayBuffer()) : null;
		},
		async exists(keys) {
			const out = new Set<string>();
			await Promise.all(keys.map(async (k) => {
				if (await retry(() => bucket.head(k))) out.add(k);
			}));
			return out;
		},
		async delete(keys) {
			for (let i = 0; i < keys.length; i += 1000) await retry(() => bucket.delete(keys.slice(i, i + 1000)));
		},
		async *list() {
			let cursor: string | undefined;
			do {
				const page = await retry(() => bucket.list({ prefix: "packs/", cursor }));
				for (const o of page.objects) yield { key: o.key, uploadedMs: o.uploaded.getTime() };
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		},
	};
}
