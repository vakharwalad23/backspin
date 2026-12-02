// One starting point, several experiments at once: prepare a machine, branch it once per idea,
// let each branch install and run what it needs in parallel, then compare and pick the winner.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/fan-out.ts
import { branch, checkpoint, createMachine, deleteMachine, retryOnReset, run, seconds } from "./client.ts";

// Which compressor squeezes this dataset best? Each needs different packages; none pollutes another.
// Levels fit the default 48 MiB guest (xz -6 or zstd -9 and up need more than its ~36 MiB of RAM).
const ideas = [
	{ name: "gzip-9", setup: "true", cmd: "gzip -9 -c /data/log > /data/out" },
	{ name: "bzip2-9", setup: "apk add -q bzip2", cmd: "bzip2 -9 -c /data/log > /data/out" },
	{ name: "xz-2", setup: "apk add -q xz", cmd: "xz -2 -c /data/log > /data/out" },
	{ name: "zstd-6", setup: "apk add -q zstd", cmd: "zstd -q -6 -c /data/log > /data/out" },
];

const base = await createMachine("fan-out-base");
const made = [base.id];
try {
	// A few MB of log-like text, the same bytes in every branch.
	await run(base.id, "mkdir -p /data && awk 'BEGIN { srand(7); for (i = 0; i < 60000; i++) printf \"%d GET /api/v1/items/%d %d %dms\\n\", 1700000000 + i, int(rand() * 500), (rand() < 0.97 ? 200 : 500), int(rand() * 900) }' > /data/log");
	const size = Number((await run(base.id, "wc -c < /data/log")).stdout.trim());
	const start = await checkpoint(base.id, "dataset ready");
	console.log(`dataset: ${(size / 1e6).toFixed(1)} MB at checkpoint ${start.id}; branching ${ideas.length} ways`);

	const results = await Promise.all(ideas.map(async (idea) => {
		const t0 = Date.now();
		const b = await branch(base.id, start.id, `fan-out-${idea.name}`);
		made.push(b.id);
		const branchedMs = Date.now() - t0;
		// Setup and run as one repeatable step: after a reset the branch is back at the dataset checkpoint.
		return retryOnReset(async () => {
			const setup = await run(b.id, idea.setup, { timeoutMs: 120_000 });
			if (setup.exitCode !== 0) return { idea, b, error: setup.stderr.trim() || `exit ${setup.exitCode}` };
			// Timed here: inside a Durable Object the clock stands still while the guest computes.
			const t1 = Date.now();
			const r = await run(b.id, `${idea.cmd} && wc -c < /data/out`, { timeoutMs: 120_000 });
			return { idea, b, branchedMs, ms: Date.now() - t1, out: Number(r.stdout.trim()), error: r.exitCode === 0 ? null : r.stderr.trim() };
		});
	}));

	for (const r of results) {
		if (r.error) console.log(`${r.idea.name.padEnd(8)} failed: ${r.error}`);
		else console.log(`${r.idea.name.padEnd(8)} ${((r.out ?? 0) / 1e3).toFixed(0).padStart(6)} KB  ratio ${(size / (r.out ?? 1)).toFixed(1).padStart(5)}x  ${seconds(r.ms ?? 0).padStart(7)}  (branch ready in ${seconds(r.branchedMs ?? 0)})`);
	}
	const best = results.filter((r) => !r.error).sort((a, b) => (a.out ?? 0) - (b.out ?? 0))[0];
	if (best) console.log(`\nwinner: ${best.idea.name} (to keep its machine, skip deleting ${best.b.id} below)`);
} finally {
	await Promise.all(made.map((id) => deleteMachine(id)));
}
