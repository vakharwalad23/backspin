import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

export interface TermHandle {
	connect(url: string, protocols: string[]): void;
	dispose(): void;
}

/** An xterm bound to a machine's terminal WebSocket; reconnects on the next keypress after a drop. */
export function mountTerminal(el: HTMLElement, onStatus: (s: string) => void): TermHandle {
	const term = new Terminal({ fontSize: 13, cursorBlink: true, theme: { background: "#000000" } });
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(el);
	fit.fit();
	let ws: WebSocket | null = null;
	let target: { url: string; protocols: string[] } | null = null;
	const enc = new TextEncoder();
	const open = () => {
		if (!target) return;
		const u = new URL(target.url, location.href);
		u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
		u.searchParams.set("cols", String(term.cols));
		u.searchParams.set("rows", String(term.rows));
		ws = new WebSocket(u, target.protocols);
		ws.binaryType = "arraybuffer";
		onStatus("connecting");
		ws.onopen = () => onStatus("connected");
		ws.onmessage = (e) => term.write(new Uint8Array(e.data as ArrayBuffer));
		ws.onclose = () => {
			ws = null;
			onStatus("disconnected");
			term.write("\r\n\x1b[90m[disconnected: press a key to reconnect]\x1b[0m\r\n");
		};
	};
	term.onData((d) => {
		if (!ws) return open();
		if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(d));
	});
	term.onResize(({ cols, rows }) => {
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
	});
	const onWindow = () => fit.fit();
	addEventListener("resize", onWindow);
	return {
		connect(url, protocols) {
			target = { url, protocols };
			ws?.close();
			term.reset();
			open();
		},
		dispose() {
			removeEventListener("resize", onWindow);
			target = null;
			ws?.close();
			term.dispose();
		},
	};
}
