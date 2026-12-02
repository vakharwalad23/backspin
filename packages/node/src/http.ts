import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";

/**
 * A Fetch Request for an incoming message, or null when the message cannot
 * be one (an absolute-form target, a malformed Host, TRACE): the caller
 * answers 400 instead of letting the constructor's throw end the process.
 */
export function toRequest(req: IncomingMessage, withBody: boolean): Request | null {
	try {
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		const method = req.method ?? "GET";
		const target = req.url ?? "/";
		if (!target.startsWith("/")) return null;
		const body = withBody && method !== "GET" && method !== "HEAD" ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : null;
		return new Request(`http://${req.headers.host ?? "localhost"}${target}`, { method, headers, body, duplex: "half" } as RequestInit);
	} catch {
		return null;
	}
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** A Response from what a machine thread sent back; a status the Fetch API refuses becomes 502. */
export function threadResponse(status: number, headers: Array<[string, string]>, body: ArrayBuffer): Response {
	if (status < 200 || status > 599) return new Response("the guest answered with an invalid status", { status: 502 });
	return new Response(NULL_BODY.has(status) ? null : body, { status, headers });
}

/** The whole body, or null once it passes `maxBytes` (the rest is not read). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<ArrayBuffer | null> {
	if (!body) return new ArrayBuffer(0);
	const parts: Uint8Array[] = [];
	let total = 0;
	for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
		total += part.byteLength;
		if (total > maxBytes) {
			await body.cancel().catch(() => {});
			return null;
		}
		parts.push(part);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out.buffer;
}
