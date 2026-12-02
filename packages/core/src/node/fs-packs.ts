import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PackStore } from "../storage.ts";

/** The shared tier as a directory: `<root>/<key>` (keys look like `packs/<hash>`). */
export function fsPackStore(root: string): PackStore {
	const path = (k: string) => join(root, k);
	return {
		async put(key, data) {
			await mkdir(dirname(path(key)), { recursive: true });
			// Unique per write: machine threads share one pid and may publish the same pack at once.
			const tmp = `${path(key)}.${crypto.randomUUID()}.tmp`;
			await writeFile(tmp, data);
			await rename(tmp, path(key));
		},
		async get(key) {
			try {
				return new Uint8Array(await readFile(path(key)));
			} catch {
				return null;
			}
		},
		async getRange(key, offset, length) {
			let f;
			try {
				f = await open(path(key));
			} catch {
				return null;
			}
			try {
				const out = new Uint8Array(length);
				const { bytesRead } = await f.read(out, 0, length, offset);
				return bytesRead === length ? out : null;
			} finally {
				await f.close();
			}
		},
		async exists(keys) {
			const out = new Set<string>();
			await Promise.all(keys.map(async (k) => {
				try {
					await stat(path(k));
					out.add(k);
				} catch {}
			}));
			return out;
		},
		async delete(keys) {
			await Promise.all(keys.map((k) => rm(path(k), { force: true })));
		},
		async *list() {
			let names: string[] = [];
			try {
				names = await readdir(join(root, "packs"));
			} catch {
				return;
			}
			for (const n of names) if (!n.endsWith(".tmp")) yield { key: `packs/${n}`, uploadedMs: (await stat(join(root, "packs", n))).mtimeMs };
		},
	};
}
