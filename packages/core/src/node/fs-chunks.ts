import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteChunkStore } from "../storage.ts";

/** The shared chunk tier as a directory: `<root>/<aa>/<hash>`. */
export function fsChunkStore(root: string): RemoteChunkStore {
	const path = (h: string) => join(root, h.slice(0, 2), h);
	return {
		async has(hashes) {
			const out = new Set<string>();
			await Promise.all(hashes.map(async (h) => {
				try {
					await stat(path(h));
					out.add(h);
				} catch {}
			}));
			return out;
		},
		async get(hash) {
			try {
				return new Uint8Array(await readFile(path(hash)));
			} catch {
				return null;
			}
		},
		async put(hash, data) {
			await mkdir(join(root, hash.slice(0, 2)), { recursive: true });
			const tmp = `${path(hash)}.${process.pid}.tmp`;
			await writeFile(tmp, data);
			await rename(tmp, path(hash));
		},
		async delete(hashes) {
			await Promise.all(hashes.map((h) => rm(path(h), { force: true })));
		},
		async *list() {
			let dirs: string[] = [];
			try {
				dirs = await readdir(root);
			} catch {
				return;
			}
			for (const d of dirs) {
				for (const f of await readdir(join(root, d))) {
					if (f.endsWith(".tmp")) continue;
					yield { hash: f, uploadedMs: (await stat(join(root, d, f))).mtimeMs };
				}
			}
		},
	};
}
