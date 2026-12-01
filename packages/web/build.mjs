// Bundles the two pages into dist/ next to the static files; the Worker serves dist/ as assets.
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });
cpSync("static", "dist", { recursive: true });
cpSync("node_modules/@xterm/xterm/css/xterm.css", "dist/xterm.css");
await build({
	entryPoints: ["src/app.ts", "src/share.ts"],
	bundle: true,
	minify: true,
	format: "esm",
	target: "es2022",
	outdir: "dist",
	splitting: true,
});
