import type { NetBackend } from "unkernel/core";
import { directBackend } from "unkernel/node";
import type { GuestNet } from "./protocol.ts";

/** IPv4 addresses a guest must not reach on "public": private, loopback, link-local, carrier-grade NAT, this-network. */
export function isPrivateIPv4(ip: string): boolean {
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
	if (!m) return true;
	const [a, b] = [Number(m[1]), Number(m[2])];
	return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
		|| (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/**
 * The guest's TCP, UDP and DNS through the host's own sockets (the SDK's
 * direct backend). On "public" names resolving to private addresses are
 * dropped and connections to them refused, so a guest cannot reach the
 * host's loopback or LAN.
 */
export function guestNetwork(mode: GuestNet, onError: (msg: string) => void): NetBackend | undefined {
	if (mode === "none") return undefined;
	const direct = directBackend();
	if (mode === "all") return direct;
	return {
		connect(addr, ev) {
			if (isPrivateIPv4(addr.host)) {
				onError(`refused a connection to a private address (port ${addr.port})`);
				queueMicrotask(() => ev.onClose(new Error("address not allowed")));
				return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
			}
			return direct.connect(addr, ev);
		},
		async lookup(name) {
			return (await direct.lookup(name)).filter((ip) => !isPrivateIPv4(ip));
		},
	};
}
