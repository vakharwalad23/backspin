import { DurableObject } from "cloudflare:workers";
import { durableSql } from "@backspin/core/cloudflare/do-sql";
import { toHex } from "@backspin/core/hash";
import { createLogger } from "@backspin/core/log";
import type { Sql } from "@backspin/core/storage";
import type { Env } from "./env.ts";

export interface MachineEntry {
	id: string;
	name: string;
	createdMs: number;
	parentMachine: string | null;
	parentCheckpoint: string | null;
}

/** A key's access: every machine of the project, or only these. */
export interface KeyGrant {
	id: string;
	machines: string[] | null;
}

export interface KeyEntry extends KeyGrant {
	label: string | null;
	createdMs: number;
}

export interface ShareEntry {
	id: string;
	machine: string;
	checkpoint: string;
	createdMs: number;
	expiresMs: number | null;
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL, label TEXT, created_ms INTEGER NOT NULL, machines TEXT)`,
	`CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_ms INTEGER NOT NULL, parent_machine TEXT, parent_checkpoint TEXT)`,
	`CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, machine TEXT NOT NULL, checkpoint TEXT NOT NULL, created_ms INTEGER NOT NULL, expires_ms INTEGER)`,
];

export async function sha256Hex(s: string): Promise<string> {
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

function parseMachines(v: unknown): string[] | null {
	if (typeof v !== "string") return null;
	const parsed: unknown = JSON.parse(v);
	return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : null;
}

export function randomId(bytes: number): string {
	return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** One project: its API keys (only SHA-256 hashes at rest), machine list and shares. */
export class Project extends DurableObject<Env> {
	private readonly sql: Sql;
	private ready = false;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = durableSql(ctx.storage);
	}

	/** Tables are created by the first write: a request naming a project that does not exist creates no storage. */
	private tables(create: boolean): boolean {
		if (this.ready) return true;
		if (!create && !this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'keys'").length) return false;
		for (const q of SCHEMA) this.sql.exec(q);
		// Projects created before keys could be limited to machines.
		if (!this.sql.exec("SELECT 1 AS x FROM pragma_table_info('keys') WHERE name = 'machines'").length) this.sql.exec("ALTER TABLE keys ADD COLUMN machines TEXT");
		return (this.ready = true);
	}

	/** Returns the full key once; only its hash is stored. `machines` limits it to those machines. */
	async createKey(trace: string, project: string, label: string | null, machines: string[] | null): Promise<{ id: string; key: string }> {
		this.tables(true);
		const id = randomId(4);
		const secret = randomId(24);
		this.sql.exec("INSERT INTO keys (id, hash, label, created_ms, machines) VALUES (?, ?, ?, ?, ?)",
			id, await sha256Hex(secret), label, Date.now(), machines ? JSON.stringify(machines) : null);
		createLogger({ trace, project }).log("key.create", { key: id, scoped: !!machines });
		return { id, key: `bsk_${project}_${secret}` };
	}

	async verifyKey(secret: string): Promise<KeyGrant | null> {
		if (!this.tables(false)) return null;
		const r = this.sql.exec("SELECT id, machines FROM keys WHERE hash = ?", await sha256Hex(secret))[0];
		return r ? { id: String(r.id), machines: parseMachines(r.machines) } : null;
	}

	listKeys(): KeyEntry[] {
		if (!this.tables(false)) return [];
		return this.sql.exec("SELECT id, label, created_ms, machines FROM keys ORDER BY created_ms").map((r) => ({
			id: String(r.id), label: r.label === null ? null : String(r.label), createdMs: Number(r.created_ms), machines: parseMachines(r.machines),
		}));
	}

	/** A new secret for the same key id, label and scope; the old secret stops working at once. */
	async rotateKey(trace: string, project: string, id: string): Promise<{ id: string; key: string } | null> {
		if (!this.tables(false) || !this.sql.exec("SELECT 1 AS x FROM keys WHERE id = ?", id).length) return null;
		const secret = randomId(24);
		this.sql.exec("UPDATE keys SET hash = ? WHERE id = ?", await sha256Hex(secret), id);
		createLogger({ trace, project }).log("key.rotate", { key: id });
		return { id, key: `bsk_${project}_${secret}` };
	}

	revokeKey(trace: string, project: string, id: string): boolean {
		if (!this.tables(false) || !this.sql.exec("SELECT 1 AS x FROM keys WHERE id = ?", id).length) return false;
		this.sql.exec("DELETE FROM keys WHERE id = ?", id);
		createLogger({ trace, project }).log("key.revoke", { key: id });
		return true;
	}

	addMachine(e: MachineEntry): void {
		this.tables(true);
		this.sql.exec("INSERT INTO machines (id, name, created_ms, parent_machine, parent_checkpoint) VALUES (?, ?, ?, ?, ?)",
			e.id, e.name, e.createdMs, e.parentMachine, e.parentCheckpoint);
	}

	removeMachine(id: string): void {
		if (!this.tables(false)) return;
		this.sql.exec("DELETE FROM machines WHERE id = ?", id);
	}

	getMachine(id: string): MachineEntry | null {
		return this.listMachines().find((m) => m.id === id) ?? null;
	}

	hasMachine(id: string): boolean {
		if (!this.tables(false)) return false;
		return this.sql.exec("SELECT 1 AS x FROM machines WHERE id = ?", id).length > 0;
	}

	listMachines(): MachineEntry[] {
		if (!this.tables(false)) return [];
		return this.sql.exec("SELECT * FROM machines ORDER BY created_ms").map((r) => ({
			id: String(r.id), name: String(r.name), createdMs: Number(r.created_ms),
			parentMachine: r.parent_machine === null ? null : String(r.parent_machine),
			parentCheckpoint: r.parent_checkpoint === null ? null : String(r.parent_checkpoint),
		}));
	}

	addShare(e: ShareEntry): void {
		this.tables(true);
		this.sql.exec("INSERT INTO shares (id, machine, checkpoint, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?)",
			e.id, e.machine, e.checkpoint, e.createdMs, e.expiresMs);
	}

	getShare(id: string): ShareEntry | null {
		return this.listShares().find((s) => s.id === id) ?? null;
	}

	listShares(): ShareEntry[] {
		if (!this.tables(false)) return [];
		return this.sql.exec("SELECT * FROM shares ORDER BY created_ms").map((r) => ({
			id: String(r.id), machine: String(r.machine), checkpoint: String(r.checkpoint), createdMs: Number(r.created_ms),
			expiresMs: r.expires_ms === null ? null : Number(r.expires_ms),
		}));
	}

	removeShare(id: string): void {
		if (!this.tables(false)) return;
		this.sql.exec("DELETE FROM shares WHERE id = ?", id);
	}
}
