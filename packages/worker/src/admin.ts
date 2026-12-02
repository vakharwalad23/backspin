import type { Logger } from "@backspin/core/log";
import type { Env } from "./env.ts";

export interface SweptObject {
	id: string;
	verdict: "kept" | "orphan" | "empty";
	why: string;
	wiped: boolean;
}

/**
 * Inspects Machine objects by id (from Cloudflare's object listing) and
 * wipes the ones nothing can reach: machines no project lists, forks past
 * their expiry, and storage without a config except a diff helper still
 * within its time. `dryRun` (the default) only reports.
 */
export async function sweepObjects(env: Env, trace: string, log: Logger, ids: string[], dryRun: boolean): Promise<SweptObject[]> {
	const out: SweptObject[] = [];
	for (const id of ids) {
		let doId: DurableObjectId;
		try {
			doId = env.MACHINE.idFromString(id);
		} catch {
			out.push({ id, verdict: "empty", why: "not an id of the Machine namespace", wiped: false });
			continue;
		}
		const stub = env.MACHINE.get(doId);
		const { stored, config, helperExpiresMs } = await stub.adminInfo(trace);
		let verdict: SweptObject["verdict"] = "kept", why = "";
		if (!stored) {
			verdict = "empty";
			why = "no storage";
		} else if (!config && helperExpiresMs !== null && Date.now() < helperExpiresMs) {
			why = "diff helper still running";
		} else if (!config) {
			verdict = "orphan";
			why = "storage without a machine";
		} else if (config.kind === "machine") {
			const listed = await env.PROJECT.get(env.PROJECT.idFromName(config.project)).hasMachine(config.id);
			if (!listed) [verdict, why] = ["orphan", "no project lists it"];
		} else if (config.expiresMs !== null && Date.now() > config.expiresMs) {
			[verdict, why] = ["orphan", "expired"];
		}
		const wiped = verdict === "orphan" && !dryRun;
		if (wiped) await stub.wipe(trace).catch(() => {});
		out.push({ id, verdict, why, wiped });
	}
	log.log("admin.sweep_objects", { inspected: ids.length, orphans: out.filter((o) => o.verdict === "orphan").length, wiped: out.filter((o) => o.wiped).length, dryRun });
	return out;
}
