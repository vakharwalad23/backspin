// End-to-end checks and measurements against a running backspin (wrangler dev or a deployment).
//   BACKSPIN_URL=http://localhost:8787 BACKSPIN_KEY=bsk_... node scripts/e2e.ts [only...] [--out file.json]
// Without BACKSPIN_KEY, BACKSPIN_ADMIN creates a project first. Exits 1 if any check fails.
import { writeFileSync } from "node:fs";

const BASE = process.env.BACKSPIN_URL ?? "http://localhost:8787";
let KEY = process.env.BACKSPIN_KEY ?? "";
const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? argv[outIdx + 1] : undefined;
const only = argv.filter((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1));

interface Checkpoint { id: string; createdMs: number; reason: string; bytesNew: number; bytesTotal: number; chunksNew: number; chunksTotal: number }
interface Info { id: string; head: string | null; state: string; storedBytes: number; storedChunks: number; checkpoints: number; written: { rows: number; bytes: number; chunks: number }; jobs: Array<{ id: string; done: boolean; exitCode: number | null }> }
interface ExecResult { stdout: string; stderr: string; exitCode: number | null; checkpoint: string | null }

const report: Record<string, unknown> = { base: BASE, startedAt: new Date().toISOString() };
const failures: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(BASE + path, {
		method,
		headers: { authorization: `Bearer ${KEY}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
	return JSON.parse(text) as T;
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
	const t = now();
	const r = await fn();
	return [r, Math.round(now() - t)];
}

function check(name: string, ok: boolean, detail = ""): void {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
	if (!ok) failures.push(name);
}

const exec = (m: string, cmd: string, extra: object = {}) => api<ExecResult>("POST", `/v1/machines/${m}/exec`, { cmd, ...extra });
const checkpoint = (m: string, label?: string) => api<Checkpoint>("POST", `/v1/machines/${m}/checkpoints`, { label });
const create = (name: string) => api<Info>("POST", "/v1/machines", { name });

/** Opens a terminal WebSocket, types `input`, and resolves with what came back once `expect` shows up. */
function terminal(path: string, input: string, expect: RegExp, protocols: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const u = new URL(BASE + path);
		u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(u, protocols);
		ws.binaryType = "arraybuffer";
		let out = "";
		const timer = setTimeout(() => (ws.close(), reject(new Error(`terminal: no ${expect} in ${JSON.stringify(out.slice(-300))}`))), 30_000);
		let typed = false;
		const type = () => {
			if (typed) return;
			typed = true;
			setTimeout(() => ws.send(new TextEncoder().encode(input)), 500);
		};
		ws.onmessage = (e) => {
			const chunk = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
			// The guest's profile asks where the cursor is; a real terminal (xterm.js) answers this itself.
			if (chunk.includes("\x1b[6n")) ws.send(new TextEncoder().encode("\x1b[24;80R"));
			out += chunk;
			type();
			if (expect.test(out)) {
				clearTimeout(timer);
				ws.close();
				resolve(out);
			}
		};
		ws.onerror = () => (clearTimeout(timer), reject(new Error("terminal: websocket error")));
	});
}

async function mcp(method: string, params: object, id: number): Promise<unknown> {
	const res = await fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const text = await res.text();
	const payload = res.headers.get("content-type")?.includes("text/event-stream")
		? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")
		: text;
	const msg = JSON.parse(payload) as { result?: unknown; error?: { message: string } };
	if (msg.error) throw new Error(`mcp ${method}: ${msg.error.message}`);
	return msg.result;
}

async function mcpTool<T>(name: string, args: object, id: number): Promise<T> {
	const r = (await mcp("tools/call", { name, arguments: args }, id)) as { content: Array<{ text: string }>; isError?: boolean };
	if (r.isError) throw new Error(`mcp ${name}: ${r.content[0]?.text}`);
	return JSON.parse(r.content[0]?.text ?? "null") as T;
}

const tests: Record<string, () => Promise<void>> = {
	async boot() {
		const [m, coldMs] = await timed(() => create("e2e-boot"));
		const warm: number[] = [];
		for (let i = 0; i < 5; i++) warm.push((await timed(() => exec(m.id, "true")))[1]);
		warm.sort((a, b) => a - b);
		const [u] = await timed(() => exec(m.id, "cat /etc/alpine-release; uname -m"));
		check("boots Alpine", /^3\.\d+/.test(u.stdout) && u.stdout.includes("aarch64"), u.stdout.trim().replace("\n", " "));
		const out = await terminal(`/v1/machines/${m.id}/terminal`, "echo hi-$((6*7))\n", /hi-42/, ["backspin", KEY]);
		check("terminal websocket", out.includes("hi-42"));
		await sleep(6000);
		await terminal(`/v1/machines/${m.id}/terminal`, "echo again-$((2*3))\n", /again-6\r\n/, ["backspin", KEY]);
		await sleep(1500);
		const tl = await api<Checkpoint[]>("GET", `/v1/machines/${m.id}/checkpoints`);
		check("shell prompt triggers a checkpoint", tl.some((c) => c.reason === "prompt"), tl.map((c) => c.reason).join(","));
		report.boot = { coldCreateMs: coldMs, warmExecMedianMs: warm[2], warmExecMs: warm };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async persistence() {
		const m = await create("e2e-persist");
		await exec(m.id, "echo persisted > /root/keep.txt && sync");
		const [inst, installMs] = await timed(() => exec(m.id, "apk add -q jq 2>&1; jq --version"));
		check("guest network installs a package", inst.exitCode === 0 && inst.stdout.includes("jq-"), inst.stdout.trim().slice(-80));
		const cp = await checkpoint(m.id, "after write");
		const [, restartMs] = await timed(() => api<Info>("POST", `/v1/machines/${m.id}/restart`));
		const r = await exec(m.id, "cat /root/keep.txt; jq --version");
		check("file survives a restart", r.stdout.startsWith("persisted\n"));
		check("installed package survives a restart", r.stdout.includes("jq-"));
		const info = await api<Info>("GET", `/v1/machines/${m.id}`);
		check("restart resumes the latest checkpoint", info.head === cp.id, `${info.head} vs ${cp.id}`);
		report.persistence = { restartRestoreMs: restartMs, apkAddMs: installMs };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async rewind() {
		const m = await create("e2e-rewind");
		await exec(m.id, "mkdir -p /root/work && echo hello > /root/work/f.txt && (setsid sh -c 'echo $$ > /root/work/pid; while :; do sleep 1; done' > /dev/null 2>&1 &) && sleep 0.5 && cat /root/work/pid");
		const pid = (await exec(m.id, "cat /root/work/pid")).stdout.trim();
		const [cp, cpMs] = await timed(() => checkpoint(m.id, "before rm"));
		await exec(m.id, `kill ${pid}; rm -rf /root/work`);
		const gone = await exec(m.id, `ls /root/work 2>&1; kill -0 ${pid} 2>&1 || echo dead`);
		check("rm -rf and kill took effect", gone.stdout.includes("dead"));
		const [, rewindMs] = await timed(() => api("POST", `/v1/machines/${m.id}/rewind`, { checkpoint: cp.id }));
		const back = await exec(m.id, `cat /root/work/f.txt; kill -0 ${pid} && echo alive`);
		check("rewind brings the file back", back.stdout.includes("hello"));
		check("rewind brings the process back", back.stdout.includes("alive"), `pid ${pid}`);

		const t1 = await checkpoint(m.id, "state one");
		await exec(m.id, "echo one > /root/state");
		const one = await checkpoint(m.id, "state one written");
		await sleep(1500);
		const at = Date.now();
		await sleep(1500);
		await exec(m.id, "echo two > /root/state");
		await checkpoint(m.id, "state two");
		const r = await api<{ checkpoint: Checkpoint }>("POST", `/v1/machines/${m.id}/rewind`, { at: new Date(at).toISOString() });
		const st = await exec(m.id, "cat /root/state");
		check("rewind by timestamp picks the newest checkpoint at or before it", r.checkpoint.id === one.id && st.stdout.trim() === "one", `${r.checkpoint.id} ${st.stdout.trim()} (t1 ${t1.id})`);
		report.rewind = { checkpointMs: cpMs, rewindMs, checkpointBytesNew: cp.bytesNew };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async branch() {
		const m = await create("e2e-branch");
		await exec(m.id, "echo base > /root/shared.txt");
		const cp = await checkpoint(m.id);
		const [b, branchMs] = await timed(() => api<Info>("POST", `/v1/machines/${m.id}/branch`, { checkpoint: cp.id, name: "e2e-branch-b" }));
		await exec(b.id, "echo branch > /root/only-branch.txt; echo changed-in-branch >> /root/shared.txt");
		await exec(m.id, "echo orig > /root/only-orig.txt");
		const ob = await exec(b.id, "ls /root; cat /root/shared.txt");
		const oo = await exec(m.id, "ls /root; cat /root/shared.txt");
		check("branch starts from the checkpoint", ob.stdout.includes("base"));
		check("branch and original diverge", ob.stdout.includes("only-branch.txt") && !ob.stdout.includes("only-orig.txt")
			&& oo.stdout.includes("only-orig.txt") && !oo.stdout.includes("only-branch.txt") && !oo.stdout.includes("changed-in-branch"));
		report.branch = { branchMs };
		await api("DELETE", `/v1/machines/${b.id}`);
		const point = (await api<Array<Checkpoint & { pinned: boolean }>>("GET", `/v1/machines/${m.id}/checkpoints`)).find((c) => c.id === cp.id);
		check("deleting a branch releases its pin on the parent", point?.pinned === false);
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async diff() {
		const m = await create("e2e-diff");
		await exec(m.id, "mkdir -p /root/d && echo a > /root/d/keep && echo x > /root/d/gone && echo 1 > /root/d/edit");
		const a = await checkpoint(m.id, "a");
		await exec(m.id, "rm /root/d/gone; echo 2 >> /root/d/edit; echo new > /root/d/new");
		const b = await checkpoint(m.id, "b");
		const [d, diffMs] = await timed(() => api<{ entries: Array<{ path: string; change: string }> }>("GET", `/v1/machines/${m.id}/diff?from=${a.id}&to=${b.id}`));
		const has = (p: string, c: string) => d.entries.some((e) => e.path === p && e.change === c);
		check("diff lists added, removed and changed files", has("/root/d/new", "added") && has("/root/d/gone", "removed") && has("/root/d/edit", "changed") && !d.entries.some((e) => e.path === "/root/d/keep"),
			JSON.stringify(d.entries.filter((e) => e.path.startsWith("/root/d"))));
		report.diff = { diffMs, entries: d.entries.length };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async share() {
		const m = await create("e2e-share");
		await exec(m.id, "echo shared-moment > /root/moment.txt");
		const cp = await checkpoint(m.id);
		const s = await api<{ id: string; url: string }>("POST", `/v1/machines/${m.id}/shares`, { checkpoint: cp.id });
		const page = await fetch(s.url);
		check("share link opens a page", page.status === 200 && (await page.text()).includes("share.js"));
		const [f, forkMs] = await timed(() => fetch(`${BASE}/s/${s.id}/forks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ttlSeconds: 60 }) }).then((r) => r.json() as Promise<{ fork: string; expiresMs: number }>));
		const out = await terminal(`/s/${s.id}/forks/${f.fork}/terminal`, "cat /root/moment.txt; echo forked > /root/moment.txt; echo done-$((1+1))\n", /done-2/, ["backspin"]);
		check("fork shows the shared moment", out.includes("shared-moment"));
		const orig = await exec(m.id, "cat /root/moment.txt");
		check("fork never touches the original", orig.stdout.trim() === "shared-moment");
		await sleep(Math.max(0, f.expiresMs - Date.now()) + 25_000);
		const after = await terminal(`/s/${s.id}/forks/${f.fork}/terminal`, "echo still-here\n", /still-here/, ["backspin"]).then(() => "alive", (e: unknown) => String(e));
		check("fork is deleted after its TTL", after !== "alive", after.slice(0, 120));
		report.share = { forkOpenMs: forkMs };
		const pinnedWhileShared = (await api<Array<Checkpoint & { pinned: boolean }>>("GET", `/v1/machines/${m.id}/checkpoints`)).find((c) => c.id === cp.id)?.pinned;
		await api("DELETE", `/v1/shares/${s.id}`);
		const pinnedAfter = (await api<Array<Checkpoint & { pinned: boolean }>>("GET", `/v1/machines/${m.id}/checkpoints`)).find((c) => c.id === cp.id)?.pinned;
		check("revoking a share releases its pin", pinnedWhileShared === true && pinnedAfter === false, `${pinnedWhileShared} -> ${pinnedAfter}`);
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async longjob() {
		const m = await create("e2e-job");
		const total = 150;
		const job = await api<{ id: string }>("POST", `/v1/machines/${m.id}/jobs`, { cmd: `i=0; while [ $i -lt ${total} ]; do i=$((i+1)); echo $i > /root/count; sleep 1; done` });
		await sleep(55_000);
		const before = Number((await exec(m.id, "cat /root/count")).stdout.trim());
		const [, restartMs] = await timed(() => api("POST", `/v1/machines/${m.id}/restart`));
		const resumed = Number((await exec(m.id, "cat /root/count")).stdout.trim());
		await sleep(3000);
		const later = Number((await exec(m.id, "cat /root/count")).stdout.trim());
		const lostS = before - resumed;
		check("long job survives a forced restart within the bound", resumed > 0 && later > resumed && lostS <= 40, `count ${before} -> ${resumed} -> ${later}, lost ${lostS}s`);
		let done = false;
		for (let i = 0; i < 40 && !done; i++) {
			await sleep(5000);
			done = (await api<Info>("GET", `/v1/machines/${m.id}`)).jobs.some((j) => j.id === job.id && j.done && j.exitCode === 0);
		}
		const final = Number((await exec(m.id, "cat /root/count")).stdout.trim());
		check("long job finishes", done && final === total, `final ${final}`);
		const tl = await api<Checkpoint[]>("GET", `/v1/machines/${m.id}/checkpoints`);
		report.longjob = { restartMs, lostSeconds: lostS, checkpoints: tl.length };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async dedupe() {
		const m = await create("e2e-dedupe");
		const run = async (label: string, work: string) => {
			const rows: Checkpoint[] = [];
			for (let i = 0; i < 4; i++) {
				if (work) await exec(m.id, work);
				else await sleep(5000);
				rows.push(await checkpoint(m.id, `${label} ${i}`));
			}
			const steady = rows.slice(1);
			const newB = steady.reduce((n, c) => n + c.bytesNew, 0) / steady.length;
			const totalB = steady.reduce((n, c) => n + c.bytesTotal, 0) / steady.length;
			return { bytesNewAvg: Math.round(newB), bytesTotalAvg: Math.round(totalB), dedupeRatio: Number((totalB / Math.max(newB, 1)).toFixed(1)), chunksNew: steady.map((c) => c.chunksNew) };
		};
		const idle = await run("idle", "");
		const light = await run("light", "echo $RANDOM >> /root/light.log");
		const heavy = await run("heavy", "dd if=/dev/urandom of=/root/big.$RANDOM bs=1M count=8 2>/dev/null; find / -xdev > /dev/null 2>&1; sync");
		const info = await api<Info>("GET", `/v1/machines/${m.id}`);
		report.dedupe = { idle, light, heavy, stored: { bytes: info.storedBytes, chunks: info.storedChunks, checkpoints: info.checkpoints } };
		check("dedupe: an idle checkpoint writes far less than its size", idle.bytesNewAvg < idle.bytesTotalAvg / 4, JSON.stringify(idle));
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async ports() {
		const m = await create("e2e-ports");
		await exec(m.id, "apk add -q busybox-extras && mkdir -p /tmp/www && echo served-by-guest > /tmp/www/index.html && httpd -p 127.0.0.1:8080 -h /tmp/www");
		const [res, ms] = await timed(() => fetch(`${BASE}/v1/machines/${m.id}/ports/8080/index.html`, { headers: { authorization: `Bearer ${KEY}` } }));
		check("a guest port answers through the proxy", res.status === 200 && (await res.text()).includes("served-by-guest"), `status ${res.status}`);
		const none = await fetch(`${BASE}/v1/machines/${m.id}/ports/9999/`, { headers: { authorization: `Bearer ${KEY}` } });
		check("a closed guest port is 502", none.status === 502, `status ${none.status}`);
		const anon = await fetch(`${BASE}/v1/machines/${m.id}/ports/8080/index.html`);
		check("the port proxy needs the key", anon.status === 401, `status ${anon.status}`);
		report.ports = { proxyMs: ms };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	/** Five minutes of light interactive use: the basis of the README cost note. */
	async cost() {
		const m = await create("e2e-cost");
		const start = await api<Info>("GET", `/v1/machines/${m.id}`);
		const t0 = now();
		while (now() - t0 < 300_000) {
			await exec(m.id, "echo $RANDOM >> /root/notes.txt; ls /root > /dev/null");
			await sleep(10_000);
		}
		const wallS = (now() - t0) / 1000;
		const end = await api<Info>("GET", `/v1/machines/${m.id}`);
		const tl = await api<Checkpoint[]>("GET", `/v1/machines/${m.id}/checkpoints`);
		const ticks = Math.round(wallS / 10);
		report.cost = {
			wallS: Math.round(wallS), checkpoints: tl.length, rowsWritten: end.written.rows - start.written.rows, alarmRows: ticks,
			bytesWritten: end.written.bytes - start.written.bytes, storedBytes: end.storedBytes, storedChunks: end.storedChunks,
		};
		check("cost scenario ran", tl.length >= 8, JSON.stringify(report.cost));
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async gc() {
		const m = await create("e2e-gc");
		for (let i = 0; i < 3; i++) {
			await exec(m.id, `dd if=/dev/urandom of=/root/f${i} bs=1M count=2 2>/dev/null; rm -f /root/f${i - 1}; sync`);
			await checkpoint(m.id, `gc ${i}`);
		}
		const before = await api<Info>("GET", `/v1/machines/${m.id}`);
		const after = await api<Info>("POST", `/v1/machines/${m.id}/gc`);
		const tl = await api<Checkpoint[]>("GET", `/v1/machines/${m.id}/checkpoints`);
		await api("POST", `/v1/machines/${m.id}/rewind`, { checkpoint: tl[0]!.id });
		const r = await exec(m.id, "echo ok");
		check("gc keeps every retained checkpoint restorable", r.stdout.trim() === "ok", `chunks ${before.storedChunks} -> ${after.storedChunks}`);
		report.gc = { chunksBefore: before.storedChunks, chunksAfter: after.storedChunks };
		await api("DELETE", `/v1/machines/${m.id}`);
	},

	async mcp() {
		await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } }, 1);
		const tools = (await mcp("tools/list", {}, 2)) as { tools: Array<{ name: string }> };
		const names = tools.tools.map((t) => t.name);
		check("mcp lists the tools", ["machine_create", "exec", "checkpoint", "timeline", "rewind", "branch", "diff"].every((n) => names.includes(n)), names.join(","));
		const m = await mcpTool<Info>("machine_create", { name: "e2e-mcp" }, 3);
		await mcpTool<ExecResult>("exec", { machine: m.id, cmd: "echo before > /root/agent.txt" }, 4);
		const risky = await mcpTool<ExecResult>("exec", { machine: m.id, cmd: "rm /root/agent.txt" }, 5);
		check("mcp exec checkpoints before running", !!risky.checkpoint);
		await mcpTool("rewind", { machine: m.id, checkpoint: risky.checkpoint }, 6);
		const back = await mcpTool<ExecResult>("exec", { machine: m.id, cmd: "cat /root/agent.txt" }, 7);
		check("mcp rewind undoes the agent's last step", back.stdout.trim() === "before");
		const tl = await mcpTool<Checkpoint[]>("timeline", { machine: m.id }, 8);
		const d = await mcpTool<{ entries: unknown[] }>("diff", { machine: m.id, from: tl[0]!.id }, 9);
		const b = await mcpTool<Info>("branch", { machine: m.id }, 10);
		check("mcp timeline, diff and branch answer", tl.length >= 3 && Array.isArray(d.entries) && !!b.id);
		await api("DELETE", `/v1/machines/${b.id}`);
		await api("DELETE", `/v1/machines/${m.id}`);
	},
};

async function main(): Promise<void> {
	if (!KEY) {
		const admin = process.env.BACKSPIN_ADMIN;
		if (!admin) throw new Error("set BACKSPIN_KEY, or BACKSPIN_ADMIN to create a project");
		const res = await fetch(`${BASE}/v1/projects`, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: JSON.stringify({ label: "e2e" }) });
		KEY = ((await res.json()) as { key: string }).key;
		console.log(`project key: ${KEY.slice(0, 18)}...`);
	}
	const names = only.length ? only : Object.keys(tests);
	// One at a time: Durable Objects can share an isolate, and each machine holds 64 MiB of guest memory.
	for (const n of names) {
		const t = tests[n];
		if (!t) throw new Error(`unknown test ${n}`);
		try {
			await t();
		} catch (e) {
			check(n, false, e instanceof Error ? e.message : String(e));
		}
	}
	report.finishedAt = new Date().toISOString();
	report.failures = failures;
	console.log(JSON.stringify(report, null, 2));
	if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2));
	process.exit(failures.length ? 1 : 0);
}

void main();
