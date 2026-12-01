#!/usr/bin/env node
import { main } from "./cli.ts";

main(process.argv.slice(2)).catch((e: unknown) => {
	process.stderr.write(`backspin: ${e instanceof Error ? e.message : String(e)}\n`);
	process.exit(1);
});
