import { connect } from "cloudflare:sockets";
import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel/core";

const DOH = "https://cloudflare-dns.com/dns-query";

/**
 * The guest's TCP and DNS through the Durable Object: outbound TCP with
 * cloudflare:sockets (which refuses private ranges and Cloudflare's own IPs)
 * and name lookups over DNS-over-HTTPS. No UDP beyond the SDK's DHCP/DNS.
 */
export function socketsBackend(onError: (msg: string) => void): NetBackend {
	return {
		connect({ host, port }, ev: NetConnectionEvents): NetConnection {
			let buffered = 0;
			let paused = false;
			let wake: (() => void) | null = null;
			let closed = false;
			const close = (err: Error | null) => {
				if (closed) return;
				closed = true;
				ev.onClose(err);
			};
			const sock = connect({ hostname: host, port }, { allowHalfOpen: true });
			const writer = sock.writable.getWriter();
			sock.opened.then(() => {
				ev.onConnect();
				void (async () => {
					const reader = sock.readable.getReader();
					for (;;) {
						while (paused) await new Promise<void>((r) => (wake = r));
						const { value, done } = await reader.read();
						if (done) return ev.onEnd();
						ev.onData(value);
					}
				})().catch((e: unknown) => close(e instanceof Error ? e : new Error(String(e))));
			}, (e: unknown) => {
				onError(`connect ${port}: ${String(e)}`);
				close(e instanceof Error ? e : new Error(String(e)));
			});
			sock.closed.then(() => close(null), (e: unknown) => close(e instanceof Error ? e : new Error(String(e))));
			return {
				write(data) {
					buffered += data.byteLength;
					writer.write(data).then(() => {
						buffered -= data.byteLength;
						if (buffered === 0) ev.onDrain();
					}, (e: unknown) => close(e instanceof Error ? e : new Error(String(e))));
				},
				end() {
					void writer.close().catch(() => {});
				},
				destroy() {
					void sock.close().catch(() => {});
					close(null);
				},
				pause() {
					paused = true;
				},
				resume() {
					paused = false;
					wake?.();
					wake = null;
				},
				get buffered() {
					return buffered;
				},
			};
		},
		async lookup(name) {
			const res = await fetch(`${DOH}?name=${encodeURIComponent(name)}&type=A`, { headers: { accept: "application/dns-json" } });
			if (!res.ok) return [];
			const body = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
			return (body.Answer ?? []).filter((a) => a.type === 1).map((a) => a.data);
		},
	};
}
