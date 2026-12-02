/** Messages between the server (main thread) and a machine's worker thread. */
export type ToThread =
	| { kind: "call"; id: number; method: string; args: unknown[] }
	| { kind: "http"; id: number; trace: string; port: number; path: string; method: string; headers: Array<[string, string]>; body: ArrayBuffer | null }
	| { kind: "term-open"; sid: number; trace: string; cols: number; rows: number }
	| { kind: "term-in"; sid: number; data: string | Uint8Array }
	| { kind: "term-close"; sid: number };

export type FromThread =
	| { kind: "result"; id: number; ok: true; value: unknown }
	| { kind: "result"; id: number; ok: false; error: string }
	| { kind: "http-result"; id: number; status: number; headers: Array<[string, string]>; body: ArrayBuffer }
	| { kind: "term-out"; sid: number; data: Uint8Array }
	| { kind: "term-closed"; sid: number }
	| { kind: "reset"; reason: string };

export interface ThreadData {
	name: string;
	dataDir: string;
	guestNet: GuestNet;
}

/** "public": the internet but no private or loopback ranges; "all": anything the host reaches; "none": no network device. */
export type GuestNet = "public" | "all" | "none";

/** Engine methods a thread answers ("call"), the rest of MachineApi but httpPort, which carries a request body. */
export const CALLS = new Set([
	"init", "info", "wake", "exec", "checkpoint", "timeline", "resolve", "rewind", "restart", "exportCheckpoint",
	"unpin", "startJob", "job", "diffDisks", "adminInfo", "destroy", "wipe", "runGc",
]);

/** Proxied bodies are buffered whole to cross the thread boundary; this bounds what one request or response can hold. */
export const PROXY_BODY_BYTES = 32 << 20;
