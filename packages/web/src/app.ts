import { mountTerminal, type TermHandle } from "./term.ts";

interface Checkpoint {
	id: string;
	createdMs: number;
	reason: string;
	label: string | null;
	bytesNew: number;
	bytesTotal: number;
	pinned: boolean;
	resumable: boolean;
}
interface Job { id: string; startedMs: number; done: boolean; exitCode: number | null }
interface DiffResult { from: string; to: string; entries: Array<{ path: string; change: string }>; chunksChanged: number }
interface MachineEntry { id: string; name: string; parentMachine: string | null }
interface MachineInfo { id: string; name: string; state: string; head: string | null; checkpoints: number; storedBytes: number; jobs: Job[] }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = "backspin.key";
let key = localStorage.getItem(KEY) ?? "";
let current: string | null = null;
let timeline: Checkpoint[] = [];
let pickA: string | null = null;
let pickB: string | null = null;
let term: TermHandle | null = null;

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(path, {
		method,
		headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data = (await res.json()) as T & { error?: string; trace?: string };
	if (!res.ok) throw new Error(`${data.error ?? res.status}${data.trace ? ` (trace ${data.trace})` : ""}`);
	return data;
}

function kib(n: number): string {
	return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : `${Math.round(n / 1024)} KiB`;
}

function say(text: string): void {
	$("out").textContent = text;
}

/** Disables the button while `fn` runs and reports errors in the output panel. */
async function busy(btn: HTMLButtonElement, label: string, fn: () => Promise<void>): Promise<void> {
	btn.disabled = true;
	say(`${label}...`);
	try {
		await fn();
	} catch (e) {
		say(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
	} finally {
		btn.disabled = false;
	}
}

async function loadMachines(): Promise<void> {
	if (!key) return;
	const list = await api<MachineEntry[]>("GET", "/v1/machines");
	const ul = $("machines");
	ul.replaceChildren(...list.map((m) => {
		const li = document.createElement("li");
		const b = document.createElement("button");
		b.textContent = m.parentMachine ? `${m.name} (branch)` : m.name;
		b.title = m.id;
		b.className = m.id === current ? "on" : "";
		b.onclick = () => void select(m.id);
		li.append(b);
		return li;
	}));
}

async function select(id: string): Promise<void> {
	current = id;
	pickA = pickB = null;
	$("detail").hidden = false;
	await loadMachines();
	const info = await api<MachineInfo>("POST", `/v1/machines/${id}/wake`);
	renderInfo(info);
	term ??= mountTerminal($("term"), (s) => ($("state").textContent = s));
	term.connect(`/v1/machines/${id}/terminal`, ["backspin", key]);
	await loadTimeline();
}

function renderInfo(info: MachineInfo): void {
	$("title").textContent = `${info.name} (${info.id})`;
	$("state").textContent = info.state;
	renderJobs(info.jobs);
}

function cell(text: string, cls = ""): HTMLTableCellElement {
	const td = document.createElement("td");
	td.textContent = text;
	if (cls) td.className = cls;
	return td;
}

function renderJobs(jobs: Job[]): void {
	const body = $("joblist").querySelector("tbody") as HTMLElement;
	body.replaceChildren(...[...jobs].reverse().map((j) => {
		const tr = document.createElement("tr");
		const status = !j.done ? "running" : j.exitCode === null ? "lost" : `exit ${j.exitCode}`;
		const log = document.createElement("button");
		log.textContent = "log";
		log.onclick = () => void busy(log, "Reading the job log", async () => {
			const r = await api<Job & { log: string }>("GET", `/v1/machines/${current}/jobs/${j.id}`);
			$("joblog").hidden = false;
			$("joblog").textContent = r.log || "(no output yet)";
			say(`job ${j.id}: ${status}`);
		});
		const td = document.createElement("td");
		td.append(log);
		tr.append(cell(j.id), cell(new Date(j.startedMs).toLocaleTimeString()), cell(status, j.done && j.exitCode !== 0 ? "rm" : ""), td);
		return tr;
	}));
}

/** The diff as a table: added green, removed red, changed amber. */
function renderDiff(d: DiffResult): void {
	const view = $("diffview");
	const kinds: Record<string, [string, string]> = { added: ["+", "add"], removed: ["-", "rm"], changed: ["~", "chg"] };
	const table = document.createElement("table");
	table.append(...d.entries.map((e) => {
		const [sign, cls] = kinds[e.change] ?? ["?", ""];
		const tr = document.createElement("tr");
		tr.append(cell(sign, cls), cell(e.path, cls));
		return tr;
	}));
	view.replaceChildren(table);
	view.hidden = !d.entries.length;
}

async function loadTimeline(): Promise<void> {
	if (!current) return;
	timeline = await api<Checkpoint[]>("GET", `/v1/machines/${current}/checkpoints`);
	renderTimeline();
}

function renderTimeline(): void {
	const track = $("track");
	const head = timeline.at(-1)?.id;
	const first = timeline[0], last = timeline.at(-1);
	if (!first || !last) return track.replaceChildren();
	const t0 = first.createdMs, t1 = Math.max(last.createdMs, t0 + 1);
	renderList(head);
	track.replaceChildren(...timeline.map((c) => {
		const d = document.createElement("button");
		d.className = `dot ${c.reason}${c.id === pickA ? " a" : ""}${c.id === pickB ? " b" : ""}${c.id === head ? " head" : ""}${c.resumable ? "" : " old"}${c.pinned ? " pin" : ""}`;
		d.style.left = `${2 + ((c.createdMs - t0) / (t1 - t0)) * 96}%`;
		d.title = `${new Date(c.createdMs).toLocaleString()}\n${c.reason}${c.label ? `: ${c.label}` : ""}\nnew ${kib(c.bytesNew)}, total ${kib(c.bytesTotal)}\n${c.id}`;
		d.onclick = (e) => {
			if (e.shiftKey) pickB = c.id;
			else pickA = c.id;
			renderTimeline();
		};
		return d;
	}));
	$("picked").textContent = `A: ${pickA ?? "-"}  B: ${pickB ?? "now"}`;
}

/** Every checkpoint as a row, newest first; clicking picks A, shift-click B, like the dots. */
function renderList(head: string | undefined): void {
	const body = $("cplist").querySelector("tbody") as HTMLElement;
	body.replaceChildren(...[...timeline].reverse().map((c) => {
		const tr = document.createElement("tr");
		tr.className = c.id === pickA || c.id === pickB ? "pick" : "";
		const marks = [c.id === head ? "head" : "", c.pinned ? "kept" : "", c.resumable ? "" : "disk only", c.id === pickA ? "A" : c.id === pickB ? "B" : ""].filter(Boolean).join(", ");
		tr.append(cell(new Date(c.createdMs).toLocaleTimeString()), cell(c.reason), cell(c.label ?? ""), cell(kib(c.bytesNew)), cell(marks));
		tr.style.cursor = "pointer";
		tr.onclick = (e) => {
			if (e.shiftKey) pickB = c.id;
			else pickA = c.id;
			renderTimeline();
		};
		return tr;
	}));
}

/** Slider position to a moment, snapped to the newest checkpoint at or before it. */
function scrubbed(): Checkpoint | null {
	const first = timeline[0], last = timeline.at(-1);
	if (!first || !last) return null;
	const at = first.createdMs + (Number(($("scrub") as HTMLInputElement).value) / 1000) * (last.createdMs - first.createdMs);
	return timeline.filter((c) => c.createdMs <= at).at(-1) ?? first;
}

function requireA(): string {
	if (!pickA) throw new Error("pick a checkpoint (A) on the timeline first");
	return pickA;
}

$("keyform").onsubmit = (e) => {
	e.preventDefault();
	key = ($("key") as HTMLInputElement).value.trim();
	localStorage.setItem(KEY, key);
	void loadMachines().catch((err: unknown) => say(String(err)));
};
($("key") as HTMLInputElement).value = key;

$("new").onclick = () => void busy($("new"), "Creating a machine", async () => {
	const m = await api<MachineInfo>("POST", "/v1/machines", { name: `machine-${new Date().toISOString().slice(11, 19)}` });
	await select(m.id);
	say(`created ${m.id}`);
});
$("cp").onclick = () => void busy($("cp"), "Checkpointing", async () => {
	const label = ($("cplabel") as HTMLInputElement).value.trim();
	const c = await api<Checkpoint>("POST", `/v1/machines/${current}/checkpoints`, label ? { label } : {});
	($("cplabel") as HTMLInputElement).value = "";
	await loadTimeline();
	say(`checkpoint ${c.id}: new ${kib(c.bytesNew)}, total ${kib(c.bytesTotal)}`);
});
$("restart").onclick = () => void busy($("restart"), "Restarting", async () => {
	renderInfo(await api<MachineInfo>("POST", `/v1/machines/${current}/restart`));
	term?.connect(`/v1/machines/${current}/terminal`, ["backspin", key]);
	say("restarted from the latest checkpoint");
});
$("delete").onclick = () => void busy($("delete"), "Deleting", async () => {
	if (!confirm(`Delete ${current} and its whole history?`)) return;
	await api("DELETE", `/v1/machines/${current}`);
	current = null;
	$("detail").hidden = true;
	await loadMachines();
	say("deleted");
});
$("rewind").onclick = () => void busy($("rewind"), "Rewinding", async () => {
	const r = await api<{ checkpoint: Checkpoint; machine: MachineInfo }>("POST", `/v1/machines/${current}/rewind`, { checkpoint: requireA() });
	renderInfo(r.machine);
	term?.connect(`/v1/machines/${current}/terminal`, ["backspin", key]);
	await loadTimeline();
	say(`rewound to ${r.checkpoint.id} (${new Date(r.checkpoint.createdMs).toLocaleString()})`);
});
$("branch").onclick = () => void busy($("branch"), "Branching", async () => {
	const m = await api<MachineInfo>("POST", `/v1/machines/${current}/branch`, pickA ? { checkpoint: pickA } : {});
	await select(m.id);
	say(`branched into ${m.id}`);
});
$("diff").onclick = () => void busy($("diff"), "Diffing", async () => {
	const q = new URLSearchParams({ from: requireA(), ...(pickB ? { to: pickB } : {}) });
	const d = await api<DiffResult>("GET", `/v1/machines/${current}/diff?${q}`);
	if (!pickB) await loadTimeline();
	renderDiff(d);
	const lines = d.entries.map((e) => `${e.change.padEnd(8)} ${e.path}`);
	say(`${d.from} -> ${d.to}: ${d.entries.length} paths, ${d.chunksChanged} disk chunks changed\n${lines.join("\n")}`);
});
$("share").onclick = () => void busy($("share"), "Sharing", async () => {
	const s = await api<{ url: string }>("POST", `/v1/machines/${current}/shares`, { checkpoint: requireA() });
	await navigator.clipboard?.writeText(s.url).catch(() => {});
	say(`share link (copied): ${s.url}`);
});
$("jobstart").onclick = () => void busy($("jobstart"), "Starting a job", async () => {
	const cmd = ($("jobcmd") as HTMLInputElement).value.trim();
	if (!cmd) throw new Error("type a command first");
	const j = await api<Job>("POST", `/v1/machines/${current}/jobs`, { cmd });
	($("jobcmd") as HTMLInputElement).value = "";
	renderInfo(await api<MachineInfo>("GET", `/v1/machines/${current}`));
	await loadTimeline();
	say(`job ${j.id} started; the machine stays awake until it ends`);
});

$("scrub").oninput = () => {
	const c = scrubbed();
	if (!c) return;
	pickA = c.id;
	$("scrubinfo").textContent = `${new Date(c.createdMs).toLocaleString()}: ${c.reason}`;
	renderTimeline();
};

void loadMachines().catch((err: unknown) => say(String(err)));
