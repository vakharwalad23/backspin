import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const HELP = `backspin - time travel for running Linux machines

Usage: backspin <command> [args] [options]

  login <url> <key>              save the endpoint and API key
  ls                             list machines
  create [--name N]              create a machine
  info <machine>                 show a machine
  exec <machine> <cmd...>        run a shell command (--checkpoint: checkpoint first, --stdin)
  ssh <machine>                  interactive terminal (Ctrl-] to leave)
  checkpoint <machine> [-l L]    checkpoint now
  timeline <machine>             list checkpoints
  rewind <machine> <cp | --at T> rewind in place (T: ISO time or epoch ms)
  branch <machine> [cp | --at T] [--name N]   new machine from a moment (default: now)
  diff <machine> <from> [to]     files changed between two checkpoints (to: now)
  share <machine> [cp] [--ttl M] share link to a moment (TTL in minutes)
  job <machine> <cmd...>         start a detached job; job <machine> --id J shows it
  restart <machine>              resume from the latest checkpoint
  port <machine> <port> [path]   HTTP GET to a server on the guest's loopback port
  keys [create|rotate|revoke]    list keys; create [--label L] [--machines m1,m2]; rotate <id>; revoke <id>
  rm <machine>                   delete a machine and its history

Config: BACKSPIN_URL and BACKSPIN_KEY, else ~/.config/backspin/config.json.
Output is JSON unless a command prints text; --json forces JSON.`;

interface Config { url: string; key: string }

const configPath = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "backspin", "config.json");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	let file: Partial<Config> = {};
	try {
		file = JSON.parse(readFileSync(configPath, "utf8")) as Partial<Config>;
	} catch {}
	const url = env.BACKSPIN_URL ?? file.url;
	const key = env.BACKSPIN_KEY ?? file.key;
	if (!url || !key) throw new Error("not logged in: run `backspin login <url> <key>` or set BACKSPIN_URL and BACKSPIN_KEY");
	return { url: url.replace(/\/+$/, ""), key };
}

/** `cp` id, or `--at` (ISO time or epoch ms), in the API's request shape. */
export function moment(cp: string | undefined, at: string | undefined): Record<string, string | number> {
	if (cp) return { checkpoint: cp };
	if (!at) return {};
	if (/^\d+$/.test(at)) return { at: Number(at) };
	if (Number.isNaN(Date.parse(at))) throw new Error(`--at: not a time: ${at}`);
	return { at };
}

async function api<T>(cfg: Config, method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(cfg.url + path, {
		method,
		headers: { authorization: `Bearer ${cfg.key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) {
		let msg = text;
		try {
			const e = JSON.parse(text) as { error?: string; trace?: string };
			msg = `${e.error ?? text}${e.trace ? ` (trace ${e.trace})` : ""}`;
		} catch {}
		throw new Error(`${res.status}: ${msg}`);
	}
	return JSON.parse(text) as T;
}

function print(v: unknown): void {
	process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
}

/** Raw-mode terminal over the machine's WebSocket; the local terminal answers the guest's queries itself. */
function ssh(cfg: Config, machine: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const u = new URL(`${cfg.url}/v1/machines/${machine}/terminal`);
		u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
		u.searchParams.set("cols", String(process.stdout.columns ?? 80));
		u.searchParams.set("rows", String(process.stdout.rows ?? 24));
		const ws = new WebSocket(u, ["backspin", cfg.key]);
		ws.binaryType = "arraybuffer";
		const stdin = process.stdin;
		const restore = () => {
			if (stdin.isTTY) stdin.setRawMode(false);
			stdin.pause();
		};
		ws.onopen = () => {
			if (stdin.isTTY) stdin.setRawMode(true);
			stdin.resume();
			stdin.on("data", (d: Buffer) => {
				if (d.length === 1 && d[0] === 0x1d) return ws.close();
				ws.send(new Uint8Array(d));
			});
			process.stdout.on("resize", () => ws.send(JSON.stringify({ type: "resize", cols: process.stdout.columns, rows: process.stdout.rows })));
		};
		ws.onmessage = (e) => process.stdout.write(new Uint8Array(e.data as ArrayBuffer));
		ws.onclose = () => {
			restore();
			resolve();
		};
		ws.onerror = () => {
			restore();
			reject(new Error("terminal connection failed"));
		};
	});
}

export async function main(argv: string[]): Promise<void> {
	const { values: o, positionals: p } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			name: { type: "string" }, label: { type: "string", short: "l" }, at: { type: "string" }, ttl: { type: "string" },
			checkpoint: { type: "boolean" }, stdin: { type: "string" }, id: { type: "string" }, json: { type: "boolean" },
			machines: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	const [cmd, m, ...rest] = p;
	if (!cmd || o.help) return void process.stdout.write(`${HELP}\n`);
	if (cmd === "login") {
		if (!m || !rest[0]) throw new Error("usage: backspin login <url> <key>");
		mkdirSync(join(configPath, ".."), { recursive: true });
		writeFileSync(configPath, JSON.stringify({ url: m, key: rest[0] }), { mode: 0o600 });
		return void process.stdout.write(`saved to ${configPath}\n`);
	}
	const cfg = loadConfig();
	const need = () => {
		if (!m) throw new Error(`usage: backspin ${cmd} <machine> ...`);
		return m;
	};
	const base = () => `/v1/machines/${need()}`;
	switch (cmd) {
		case "ls":
			return print(await api(cfg, "GET", "/v1/machines"));
		case "create":
			return print(await api(cfg, "POST", "/v1/machines", { name: o.name ?? m }));
		case "info":
			return print(await api(cfg, "GET", base()));
		case "exec": {
			const r = await api<{ stdout: string; stderr: string; exitCode: number | null; checkpoint: string | null }>(cfg, "POST", `${base()}/exec`, { cmd: rest.join(" "), stdin: o.stdin, checkpoint: !!o.checkpoint });
			if (o.json) return print(r);
			process.stdout.write(r.stdout);
			process.stderr.write(r.stderr);
			if (r.checkpoint) process.stderr.write(`[checkpoint ${r.checkpoint}]\n`);
			process.exitCode = r.exitCode ?? 1;
			return;
		}
		case "ssh":
			return ssh(cfg, need());
		case "checkpoint":
			return print(await api(cfg, "POST", `${base()}/checkpoints`, { label: o.label }));
		case "timeline": {
			const tl = await api<Array<{ id: string; createdMs: number; reason: string; label: string | null; bytesNew: number }>>(cfg, "GET", `${base()}/checkpoints`);
			if (o.json) return print(tl);
			for (const c of tl) process.stdout.write(`${c.id}  ${new Date(c.createdMs).toISOString()}  ${c.reason.padEnd(8)} ${String(Math.round(c.bytesNew / 1024)).padStart(7)} KiB new  ${c.label ?? ""}\n`);
			return;
		}
		case "rewind": {
			const t = moment(rest[0], o.at);
			if (!Object.keys(t).length) throw new Error("usage: backspin rewind <machine> <checkpoint | --at TIME>");
			return print(await api(cfg, "POST", `${base()}/rewind`, t));
		}
		case "branch":
			return print(await api(cfg, "POST", `${base()}/branch`, { ...moment(rest[0], o.at), name: o.name }));
		case "diff": {
			if (!rest[0]) throw new Error("usage: backspin diff <machine> <from> [to]");
			const q = new URLSearchParams({ from: rest[0], ...(rest[1] ? { to: rest[1] } : {}) });
			const d = await api<{ from: string; to: string; entries: Array<{ path: string; change: string }> }>(cfg, "GET", `${base()}/diff?${q}`);
			if (o.json) return print(d);
			const sign = { added: "+", removed: "-", changed: "~" } as Record<string, string>;
			process.stdout.write(`${d.from} -> ${d.to}\n`);
			for (const e of d.entries) process.stdout.write(`${sign[e.change] ?? "?"} ${e.path}\n`);
			return;
		}
		case "share": {
			const s = await api<{ url: string }>(cfg, "POST", `${base()}/shares`, { ...moment(rest[0], o.at), ttlMinutes: o.ttl ? Number(o.ttl) : undefined });
			return void process.stdout.write(`${s.url}\n`);
		}
		case "job":
			if (o.id) return print(await api(cfg, "GET", `${base()}/jobs/${o.id}`));
			return print(await api(cfg, "POST", `${base()}/jobs`, { cmd: rest.join(" ") }));
		case "restart":
			return print(await api(cfg, "POST", `${base()}/restart`));
		case "rm":
			return print(await api(cfg, "DELETE", base()));
		case "port": {
			if (!rest[0]) throw new Error("usage: backspin port <machine> <port> [path]");
			const res = await fetch(`${cfg.url}${base()}/ports/${rest[0]}${rest[1]?.startsWith("/") ? rest[1] : `/${rest[1] ?? ""}`}`, { headers: { authorization: `Bearer ${cfg.key}` } });
			process.stdout.write(Buffer.from(await res.arrayBuffer()));
			if (!res.ok) process.exitCode = 1;
			return;
		}
		case "keys":
			if (!m) return print(await api(cfg, "GET", "/v1/keys"));
			if (m === "create") return print(await api(cfg, "POST", "/v1/keys", { label: o.label, machines: o.machines ? o.machines.split(",") : undefined }));
			if (m === "rotate" && rest[0]) return print(await api(cfg, "POST", `/v1/keys/${rest[0]}/rotate`));
			if (m === "revoke" && rest[0]) return print(await api(cfg, "DELETE", `/v1/keys/${rest[0]}`));
			throw new Error("usage: backspin keys [create [--label L] [--machines m1,m2] | rotate <id> | revoke <id>]");
		default:
			throw new Error(`unknown command ${cmd}; backspin --help lists them`);
	}
}
