import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IMAGE, verifyImage } from "@backspin/engine/image";

let cached: Promise<Uint8Array> | null = null;

/** The pinned distro image, downloaded once into `<dataDir>/images` and checked against its hash. */
export function cachedImage(dataDir: string): Promise<Uint8Array> {
	cached ??= (async () => {
		const file = join(dataDir, "images", `${IMAGE.sha256}.erofs`);
		try {
			return await verifyImage(new Uint8Array(await readFile(file)));
		} catch {
			const res = await fetch(IMAGE.url);
			if (!res.ok) throw new Error(`downloading the distro image: ${res.status}`);
			const bytes = await verifyImage(new Uint8Array(await res.arrayBuffer()));
			await mkdir(join(dataDir, "images"), { recursive: true });
			await writeFile(`${file}.tmp`, bytes);
			await rename(`${file}.tmp`, file);
			return bytes;
		}
	})().catch((e: unknown) => {
		cached = null;
		throw e;
	});
	return cached;
}
