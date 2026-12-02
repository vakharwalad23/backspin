// Find the step that broke it: binary-search a machine's history with throwaway branches, each one
// opened at a past moment just to run the test, then show what that step changed on disk.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/bisect.ts
import { branch, checkpoint, createMachine, deleteMachine, diff, run, type Checkpoint } from "./client.ts";

const TEST = "/app/test.sh";
const steps = [
	{ intent: "add a timeout", cmd: "echo 'timeout=30' >> /app/app.conf" },
	{ intent: "turn on info logging", cmd: "echo 'log=info' >> /app/app.conf" },
	{ intent: "warm the cache", cmd: "mkdir -p /app/cache && seq 1 1000 > /app/cache/ids" },
	{ intent: "rename log to loglevel", cmd: "sed -i 's/^log=/loglevel=/' /app/app.conf" },
	{ intent: "make retries readable", cmd: "sed -i 's/^retries=3/retries=three/' /app/app.conf" },
	{ intent: "add color output", cmd: "echo 'color=auto' >> /app/app.conf" },
	{ intent: "enable feature x", cmd: "echo 'feature_x=on' >> /app/app.conf" },
	{ intent: "bump the version", cmd: "echo 2.0.0 > /app/VERSION" },
];

const m = await createMachine("bisect");
try {
	await run(m.id, "mkdir -p /app && echo 'retries=3' > /app/app.conf && echo 1.0.0 > /app/VERSION && cat > /app/test.sh && chmod +x /app/test.sh", {
		stdin: "#!/bin/sh\nretries=$(sed -n 's/^retries=//p' /app/app.conf)\ntest \"$retries\" -ge 1 2>/dev/null\n",
	});
	// states[i]: the machine after i steps; states[0] is known good.
	const states: Checkpoint[] = [await checkpoint(m.id, "known good")];
	for (const [i, s] of steps.entries()) {
		await run(m.id, s.cmd);
		states.push(await checkpoint(m.id, `step ${i + 1}: ${s.intent}`));
	}
	console.log(`history: ${states.length - 1} steps; the test passes now? ${(await run(m.id, TEST)).exitCode === 0}`);

	// Each probe is a branch at a past moment: the original machine never moves.
	const passesAt = async (i: number) => {
		const probe = await branch(m.id, states[i]?.id ?? "", `bisect-probe-${i}`);
		try {
			return (await run(probe.id, TEST)).exitCode === 0;
		} finally {
			await deleteMachine(probe.id);
		}
	};
	let good = 0, bad = states.length - 1;
	while (bad - good > 1) {
		const mid = Math.floor((good + bad) / 2);
		const ok = await passesAt(mid);
		console.log(`  probe after step ${mid}: ${ok ? "passes" : "fails"}`);
		if (ok) good = mid;
		else bad = mid;
	}

	console.log(`\nfirst bad step: ${bad} (${steps[bad - 1]?.intent})`);
	const changed = await diff(m.id, states[good]?.id ?? "", states[bad]?.id ?? "");
	for (const e of changed.entries) console.log(`  ${e.change} ${e.path}`);
	const show = await branch(m.id, states[bad]?.id ?? "", "bisect-show");
	console.log(`  /app/app.conf then:\n${(await run(show.id, "sed 's/^/    /' /app/app.conf")).stdout}`);
	await deleteMachine(show.id);
} finally {
	await deleteMachine(m.id);
}
