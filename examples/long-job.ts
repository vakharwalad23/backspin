// A job that outlives the process running it: start it, force a restart halfway (what an eviction or
// a deploy does), and watch it carry on from the latest checkpoint and finish.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/long-job.ts
import { api, createMachine, deleteMachine, run, type Job } from "./client.ts";

const STEPS = 90;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const progress = async (id: string) => Number((await run(id, "cat /root/progress 2>/dev/null || echo 0")).stdout.trim());

const m = await createMachine("long-job");
try {
	const job = await api<Job>("POST", `/v1/machines/${m.id}/jobs`, {
		cmd: `i=0; while [ $i -lt ${STEPS} ]; do i=$((i+1)); echo $i > /root/progress; sleep 1; done; echo "finished all ${STEPS} steps"`,
	});
	console.log(`job ${job.id} started on ${m.id}`);

	await sleep(45_000);
	const before = await progress(m.id);
	await api("POST", `/v1/machines/${m.id}/restart`);
	const after = await progress(m.id);
	console.log(`forced restart at step ${before}: resumed at step ${after} (${before - after} s of work redone, the bound is 40 s)`);

	for (;;) {
		const j = await api<Job>("GET", `/v1/machines/${m.id}/jobs/${job.id}`);
		if (j.done) {
			console.log(`done, exit ${j.exitCode}: ${(j.log ?? "").trim()}`);
			break;
		}
		console.log(`  step ${await progress(m.id)}/${STEPS}`);
		await sleep(10_000);
	}
} finally {
	await deleteMachine(m.id);
}
