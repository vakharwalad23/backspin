/// <reference path="./unkernel-core.d.ts" />
import type { PackStore, Sql } from "@backspin/core/storage";
import type { CreateKernelOptions, KernelInstance, NetBackend } from "unkernel/core";

export type Vm = KernelInstance;

/**
 * What a machine needs from the runtime that hosts it: a Durable Object on
 * Cloudflare, a worker thread on Node. One host serves one machine.
 */
export interface MachineHost {
	/** This machine's own SQLite database. */
	readonly sql: Sql;
	/** The shared tier other machines read packs from. */
	readonly packs: PackStore;
	/** The compiled unkernel bundle (its data disk template is read from it). */
	readonly kernel: WebAssembly.Module;
	/** JSON records the shared-tier GC reads (`transfers/<id>.json`). */
	putRecord(key: string, value: unknown): Promise<void>;
	deleteRecord(key: string): Promise<void>;
	/** The distro image bytes (checked against its pinned hash). */
	image(): Promise<Uint8Array>;
	/** Starts a kernel on this host (the JIT where the runtime can compile wasm). */
	startKernel(opts: CreateKernelOptions): Promise<Vm>;
	/** The guest's network, or undefined for none. */
	network(onError: (msg: string) => void): NetBackend | undefined;
	setAlarm(atMs: number): Promise<void>;
	deleteAlarm(): Promise<void>;
	/** Deletes everything this machine stored. */
	deleteAll(): Promise<void>;
	/**
	 * Waits until writes are durable, then drops this machine's process (its
	 * kernel and memory): a stopped kernel cannot be replaced in place, so
	 * the next call starts a fresh one. Never returns.
	 */
	reset(reason: string): Promise<never>;
}

/** A terminal connection, whatever carries it (a Workers WebSocket, a Node ws, a thread port). */
export interface TerminalSocket {
	send(data: Uint8Array): void;
	close(code?: number, reason?: string): void;
	/** Text frames are control messages or input; binary frames are input bytes. */
	onMessage(fn: (data: string | Uint8Array) => void): void;
	onClose(fn: () => void): void;
}
