import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Records } from "@backspin/engine/directory";

/** Shared JSON records as files under `<dataDir>/records/<key>`. */
export function fsRecords(dataDir: string): Records {
	const root = join(dataDir, "records");
	const path = (key: string) => {
		if (!/^[a-z]+\/[0-9a-zA-Z_-]+\.json$/.test(key)) throw new Error(`bad record key ${key}`);
		return join(root, key);
	};
	return {
		async get(key) {
			try {
				return JSON.parse(await readFile(path(key), "utf8"));
			} catch {
				return null;
			}
		},
		async put(key, value) {
			const p = path(key);
			await mkdir(dirname(p), { recursive: true });
			await writeFile(`${p}.tmp`, JSON.stringify(value));
			await rename(`${p}.tmp`, p);
		},
		async delete(key) {
			await rm(path(key), { force: true });
		},
		async *list(prefix) {
			let names: string[] = [];
			try {
				names = await readdir(join(root, prefix));
			} catch {
				return;
			}
			for (const n of names) {
				if (!n.endsWith(".json")) continue;
				const key = `${prefix}${n}`;
				const value = await this.get(key);
				if (value !== null) yield { key, value };
			}
		},
	};
}
