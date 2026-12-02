import { DurableObject } from "cloudflare:workers";
import { durableSql } from "@backspin/core/cloudflare/do-sql";
import { ProjectStore } from "@backspin/engine/project";
import type { Env } from "./env.ts";

/** One project per Durable Object; the logic is the engine's ProjectStore. */
export class Project extends DurableObject<Env> {
	private readonly p: ProjectStore;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.p = new ProjectStore(durableSql(ctx.storage));
	}

	createKey(...a: Parameters<ProjectStore["createKey"]>) { return this.p.createKey(...a); }
	verifyKey(...a: Parameters<ProjectStore["verifyKey"]>) { return this.p.verifyKey(...a); }
	listKeys() { return this.p.listKeys(); }
	rotateKey(...a: Parameters<ProjectStore["rotateKey"]>) { return this.p.rotateKey(...a); }
	revokeKey(...a: Parameters<ProjectStore["revokeKey"]>) { return this.p.revokeKey(...a); }
	addMachine(...a: Parameters<ProjectStore["addMachine"]>) { return this.p.addMachine(...a); }
	removeMachine(...a: Parameters<ProjectStore["removeMachine"]>) { return this.p.removeMachine(...a); }
	getMachine(...a: Parameters<ProjectStore["getMachine"]>) { return this.p.getMachine(...a); }
	hasMachine(...a: Parameters<ProjectStore["hasMachine"]>) { return this.p.hasMachine(...a); }
	listMachines() { return this.p.listMachines(); }
	addShare(...a: Parameters<ProjectStore["addShare"]>) { return this.p.addShare(...a); }
	getShare(...a: Parameters<ProjectStore["getShare"]>) { return this.p.getShare(...a); }
	listShares() { return this.p.listShares(); }
	removeShare(...a: Parameters<ProjectStore["removeShare"]>) { return this.p.removeShare(...a); }
}
