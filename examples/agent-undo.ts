// Let an agent run anything: every step runs behind a checkpoint, a health check follows it, and a
// step that breaks the machine is rewound as if it never ran (files, processes and all).
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/agent-undo.ts
import { createMachine, deleteMachine, rewind, run, seconds } from "./client.ts";

// What an agent might decide to do; two of these steps are classic mistakes.
const steps = [
	{ intent: "set up the project and its worker", cmd: "mkdir -p /app && printf 'todo: ship it\\n' > /app/notes.txt && printf '#!/bin/sh\\necho building\\n' > /app/build.sh && chmod +x /app/build.sh && (while true; do date +%s > /app/heartbeat; sleep 1; done) > /dev/null 2>&1 &" },
	{ intent: "free up disk space", cmd: "rm -rf /app" },
	{ intent: "add a test script", cmd: "printf '#!/bin/sh\\ntest -s /app/notes.txt\\n' > /app/test.sh && chmod +x /app/test.sh" },
	{ intent: "stop noisy processes", cmd: "kill $(pgrep -f 'heart[b]eat')" },
	{ intent: "run the build", cmd: "/app/build.sh" },
];

// The agent's definition of "the machine still works".
const HEALTHY = "test -s /app/notes.txt && test -x /app/build.sh && test $(( $(date +%s) - $(cat /app/heartbeat) )) -le 2";

// Long enough for the worker to write a heartbeat (it does every second, also right after a rewind).
const settle = () => new Promise((done) => setTimeout(done, 3000));

const m = await createMachine("agent-undo");
console.log(`machine ${m.id}`);
try {
	for (const [i, step] of steps.entries()) {
		const r = await run(m.id, step.cmd, { checkpoint: true });
		await settle();
		const health = await run(m.id, HEALTHY);
		if (health.exitCode === 0) {
			console.log(`step ${i + 1} ok      ${step.intent}`);
			continue;
		}
		const t0 = Date.now();
		await rewind(m.id, r.checkpoint ?? "");
		const rewoundMs = Date.now() - t0;
		await settle();
		let again = await run(m.id, HEALTHY);
		// The guest clock can lead the host's for a moment after a restore; give the worker one more beat.
		if (again.exitCode !== 0) {
			await settle();
			again = await run(m.id, HEALTHY);
		}
		console.log(`step ${i + 1} UNDONE  ${step.intent}: it broke the machine; rewound in ${seconds(rewoundMs)}, healthy again: ${again.exitCode === 0}`);
	}
	const final = await run(m.id, "ls /app; echo heartbeat age: $(( $(date +%s) - $(cat /app/heartbeat) ))s");
	console.log(`\nafter the run:\n${final.stdout}`);
} finally {
	await deleteMachine(m.id);
}
