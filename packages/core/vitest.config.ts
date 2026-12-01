import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const harness = (name: string) => ({ "#harness": fileURLToPath(new URL(`./test/harness-${name}.ts`, import.meta.url)) });

export default defineConfig({
	test: {
		projects: [
			{
				resolve: { alias: harness("node") },
				test: { name: "node", include: ["test/**/*.test.ts"], environment: "node" },
			},
			{
				plugins: [cloudflareTest({ wrangler: { configPath: "./test/wrangler.jsonc" } })],
				resolve: { alias: harness("workers") },
				test: { name: "workers", include: ["test/**/*.test.ts"], exclude: ["test/**/*.node.test.ts"] },
			},
		],
	},
});
