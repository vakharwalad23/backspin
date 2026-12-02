// See exactly what a command did to the disk before trusting it: checkpoint, run it, diff the two
// moments, then rewind so the machine is as it was. Handy for install scripts you did not write.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/what-changed.ts ["command"]
import { checkpoint, createMachine, deleteMachine, diff, rewind, run, type DiffEntry } from "./client.ts";

const cmd = process.argv[2] ?? "apk add -q jq && echo 'alias ll=\"ls -l\"' >> /etc/profile && rm /etc/motd";

const m = await createMachine("what-changed");
try {
	const before = await checkpoint(m.id, "before the command");
	const r = await run(m.id, cmd, { timeoutMs: 120_000 });
	console.log(`$ ${cmd}\nexit ${r.exitCode} in ${(r.ms / 1000).toFixed(1)} s\n`);

	const { entries } = await diff(m.id, before.id);
	const by = (change: DiffEntry["change"]) => entries.filter((e) => e.change === change).map((e) => e.path);
	for (const change of ["added", "changed", "removed"] as const) {
		const paths = by(change);
		console.log(`${change} (${paths.length})`);
		for (const p of paths.slice(0, 12)) console.log(`  ${p}`);
		if (paths.length > 12) console.log(`  ... and ${paths.length - 12} more`);
	}

	await rewind(m.id, before.id);
	const check = await run(m.id, "command -v jq || echo 'jq: gone'; test -f /etc/motd && echo '/etc/motd: back'");
	console.log(`\nrewound to ${before.id}:\n${check.stdout}`);
} finally {
	await deleteMachine(m.id);
}
