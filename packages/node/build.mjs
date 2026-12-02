// Bundles the server and the machine thread; unkernel and ws stay external (unkernel ships its own wasm).
import { build } from "esbuild";

await build({
	entryPoints: { server: "src/server.ts", thread: "src/thread.ts" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	external: ["unkernel", "unkernel/*", "ws"],
	banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
