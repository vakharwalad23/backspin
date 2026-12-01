import type { Vm } from "./kernel.ts";

interface TerminalOptions {
	cols: number;
	rows: number;
	onInput: () => void;
}

/** Text frames are JSON control messages; everything else is terminal bytes. */
type Control = { type: "resize"; cols: number; rows: number };

function parseControl(s: string): Control | null {
	try {
		const v: unknown = JSON.parse(s);
		if (v && typeof v === "object" && "type" in v && v.type === "resize" && "cols" in v && "rows" in v
			&& Number.isInteger(v.cols) && Number.isInteger(v.rows)) return { type: "resize", cols: Number(v.cols), rows: Number(v.rows) };
	} catch {}
	return null;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? Math.floor(n) : lo));

/**
 * A login shell on its own pty, bridged to a WebSocket. The guest's
 * profile hook (machine.ts PROMPT_HOOK) reports each prompt to the host.
 */
export async function attachTerminal(vm: Vm, ws: WebSocket, opts: TerminalOptions): Promise<void> {
	const pty = await vm.spawn("/bin/sh", ["-l"], {
		user: "root",
		cols: clamp(opts.cols, 10, 500),
		rows: clamp(opts.rows, 5, 200),
	});
	// workerd hands binary frames over as Blobs; a chain keeps input in order across their async reads.
	let input: Promise<unknown> = Promise.resolve();
	ws.addEventListener("message", (ev) => {
		const data: unknown = ev.data;
		if (typeof data === "string") {
			const c = parseControl(data);
			if (c) {
				pty.resize(clamp(c.cols, 10, 500), clamp(c.rows, 5, 200));
				return;
			}
		}
		opts.onInput();
		input = input.then(async () => {
			const bytes = typeof data === "string" ? data : data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data as ArrayBuffer);
			await pty.write(bytes);
		}).catch(() => {});
	});
	ws.addEventListener("close", () => void pty.close());
	void pty.output.pipeTo(new WritableStream({
		write(chunk: Uint8Array) {
			ws.send(chunk);
		},
	})).catch(() => {}).finally(() => {
		try {
			ws.close(1000, "shell ended");
		} catch {}
	});
}
