import { HASH_BYTES, fromHex, toHex } from "./hash.ts";
import type { ChunkLocation } from "./storage.ts";

/** A chunk that reads as zeros: never stored. */
export const ZERO_HASH = "0".repeat(HASH_BYTES * 2);

const CHECKPOINT_REASONS = ["boot", "manual", "exec", "periodic", "prompt", "idle", "job"] as const;
export type CheckpointReason = (typeof CHECKPOINT_REASONS)[number];

export function isCheckpointReason(v: unknown): v is CheckpointReason {
	return typeof v === "string" && (CHECKPOINT_REASONS as readonly string[]).includes(v);
}

export interface MemoryMap {
	bytes: number;
	chunkSize: number;
	/** One hash per chunk, ZERO_HASH for an all-zero chunk. */
	hashes: string[];
}

export interface DiskMap {
	size: number;
	chunkSize: number;
	/** Write generation the guest saw at the checkpoint (unkernel's restore check). */
	gen: number;
	/** Chunks that differ from the disk's template; absent ones read from it. */
	entries: Map<number, string>;
}

export interface Manifest {
	id: string;
	parent: string | null;
	createdMs: number;
	/** Guest monotonic clock at the checkpoint. */
	uptimeMs: number;
	reason: CheckpointReason;
	label: string | null;
	memory: MemoryMap;
	disk: DiskMap;
	/** Everything in the kernel snapshot except memory, as JSON (encodeHost). */
	host: string;
	/** The kernel build that took it (unkernel's version); "" for checkpoints from before this was recorded. */
	kernel: string;
	bytesNew: number;
	bytesTotal: number;
	chunksNew: number;
	chunksTotal: number;
	pinned: boolean;
}

export type ManifestSummary = Omit<Manifest, "memory" | "disk" | "host">;

export function newCheckpointId(nowMs: number): string {
	const rand = toHex(crypto.getRandomValues(new Uint8Array(3)));
	return `c${nowMs.toString(36).padStart(9, "0")}${rand}`;
}

export function encodeMemoryHashes(hashes: readonly string[]): Uint8Array {
	const out = new Uint8Array(hashes.length * HASH_BYTES);
	hashes.forEach((h, i) => out.set(fromHex(h), i * HASH_BYTES));
	return out;
}

export function decodeMemoryHashes(b: Uint8Array): string[] {
	const out: string[] = [];
	for (let off = 0; off < b.length; off += HASH_BYTES) out.push(toHex(b.subarray(off, off + HASH_BYTES)));
	return out;
}

const DISK_ENTRY = 4 + HASH_BYTES;

export function encodeDiskEntries(entries: ReadonlyMap<number, string>): Uint8Array {
	const keys = [...entries.keys()].sort((a, b) => a - b);
	const out = new Uint8Array(keys.length * DISK_ENTRY);
	const dv = new DataView(out.buffer);
	keys.forEach((k, i) => {
		dv.setUint32(i * DISK_ENTRY, k, true);
		out.set(fromHex(entries.get(k) as string), i * DISK_ENTRY + 4);
	});
	return out;
}

export function decodeDiskEntries(b: Uint8Array): Map<number, string> {
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const out = new Map<number, string>();
	for (let off = 0; off < b.length; off += DISK_ENTRY)
		out.set(dv.getUint32(off, true), toHex(b.subarray(off + 4, off + DISK_ENTRY)));
	return out;
}

/** Every stored chunk a manifest needs (zero chunks are never stored). */
export function manifestHashes(m: Pick<Manifest, "memory" | "disk">): Set<string> {
	const out = new Set<string>();
	for (const h of m.memory.hashes) if (h !== ZERO_HASH) out.add(h);
	for (const h of m.disk.entries.values()) if (h !== ZERO_HASH) out.add(h);
	return out;
}

/** JSON with Uint8Array values kept as base64. */
export function encodeHost(value: unknown): string {
	return JSON.stringify(value, (_k, v: unknown) => (v instanceof Uint8Array ? { $u8: toBase64(v) } : v));
}

export function decodeHost<T>(json: string): T {
	return JSON.parse(json, (_k, v: unknown) => {
		if (v && typeof v === "object" && "$u8" in v && typeof v.$u8 === "string") return fromBase64(v.$u8);
		return v;
	}) as T;
}

function toBase64(b: Uint8Array): string {
	let s = "";
	for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
	return btoa(s);
}

function fromBase64(s: string): Uint8Array {
	const bin = atob(s);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** A manifest as JSON for RPC and R2 (branch, share and diff transfers), with where its chunks sit in the shared tier. */
export interface WireManifest extends Omit<Manifest, "disk"> {
	disk: Omit<DiskMap, "entries"> & { entries: Array<[number, string]> };
	/** [hash, pack, offset, length] for every stored chunk the receiver may need. */
	locations?: Array<[string, string, number, number]>;
}

export function toWire(m: Manifest, locations?: ReadonlyMap<string, ChunkLocation>): WireManifest {
	const w: WireManifest = { ...m, disk: { ...m.disk, entries: [...m.disk.entries] } };
	if (locations) w.locations = [...locations].map(([h, l]) => [h, l.pack, l.offset, l.length]);
	return w;
}

export function wireLocations(w: WireManifest): Map<string, ChunkLocation> {
	return new Map((w.locations ?? []).map(([h, pack, offset, length]) => [h, { pack, offset, length }]));
}

const HEX32 = /^[0-9a-f]{32}$/;

export function fromWire(w: WireManifest): Manifest {
	if (!w || typeof w.id !== "string" || !isCheckpointReason(w.reason)) throw new Error("not a checkpoint manifest");
	if (!Array.isArray(w.memory?.hashes) || !w.memory.hashes.every((h) => HEX32.test(h))) throw new Error("bad memory chunk list");
	if (!Array.isArray(w.disk?.entries) || !w.disk.entries.every(([k, h]) => Number.isInteger(k) && HEX32.test(h))) throw new Error("bad disk map");
	if (w.locations && !w.locations.every(([h, p, o, l]) => HEX32.test(h) && /^packs\/[0-9a-f]{32}$/.test(p) && Number.isInteger(o) && Number.isInteger(l))) throw new Error("bad chunk locations");
	const { locations: _l, ...m } = w;
	// Shares and branches recorded before checkpoints named their kernel build carry no `kernel`.
	return { ...m, kernel: typeof w.kernel === "string" ? w.kernel : "", disk: { ...w.disk, entries: new Map(w.disk.entries) } };
}
