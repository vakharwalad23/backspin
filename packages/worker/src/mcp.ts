import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { asApiError, type Service, type Target } from "@backspin/engine/service";

const machine = z.string().describe("machine id (m + 12 hex)");
const moment = {
	checkpoint: z.string().optional().describe("checkpoint id"),
	at: z.string().optional().describe("ISO time or epoch ms: the newest checkpoint at or before it"),
};

function toTarget(v: { checkpoint?: string | undefined; at?: string | undefined }): Target {
	if (v.checkpoint) return { checkpoint: v.checkpoint };
	if (!v.at) return {};
	const atMs = /^\d+$/.test(v.at) ? Number(v.at) : Date.parse(v.at);
	if (!Number.isFinite(atMs)) throw new Error("at must be an ISO time or epoch ms");
	return { atMs };
}

async function result(fn: () => Promise<unknown>) {
	try {
		return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
	} catch (e) {
		return { isError: true, content: [{ type: "text" as const, text: asApiError(e).message }] };
	}
}

/** The MCP tools. Every `exec` checkpoints first, so an agent can always rewind its last step. */
function server(svc: Service): McpServer {
	const s = new McpServer({ name: "backspin", version: "0.1.0" });
	s.registerTool("machine_create", {
		description: "Create a Linux machine (Alpine, aarch64) with a recorded history.",
		inputSchema: z.object({ name: z.string().optional() }),
	}, (a) => result(() => svc.createMachine({ name: a.name })));
	s.registerTool("machine_list", { description: "List this project's machines.", inputSchema: z.object({}) }, () => result(() => svc.listMachines()));
	s.registerTool("exec", {
		description: "Run a shell command as root. A checkpoint is taken right before it runs; its id is returned so the step can be undone with rewind.",
		inputSchema: z.object({ machine, cmd: z.string(), stdin: z.string().optional(), timeoutMs: z.number().int().positive().optional() }),
	}, (a) => result(() => svc.exec(a.machine, { cmd: a.cmd, stdin: a.stdin, timeoutMs: a.timeoutMs, checkpoint: true })));
	s.registerTool("checkpoint", {
		description: "Checkpoint the running machine (memory, processes and disk) without stopping it.",
		inputSchema: z.object({ machine, label: z.string().optional() }),
	}, (a) => result(() => svc.checkpoint(a.machine, a.label ?? null)));
	s.registerTool("timeline", { description: "List a machine's checkpoints, oldest first.", inputSchema: z.object({ machine }) }, (a) => result(() => svc.timeline(a.machine)));
	s.registerTool("rewind", {
		description: "Rewind the machine in place to a checkpoint or a moment; files and running processes come back.",
		inputSchema: z.object({ machine, ...moment }),
	}, (a) => result(() => {
		const t = toTarget(a);
		if (!t.checkpoint && t.atMs === undefined) throw new Error("give checkpoint or at");
		return svc.rewind(a.machine, t);
	}));
	s.registerTool("branch", {
		description: "Create a new machine from a checkpoint or moment (default: now). The original keeps running.",
		inputSchema: z.object({ machine, ...moment, name: z.string().optional() }),
	}, (a) => result(() => svc.branch(a.machine, toTarget(a), a.name)));
	s.registerTool("diff", {
		description: "List files added, removed or changed between two moments (to defaults to now).",
		inputSchema: z.object({ machine, from: z.string().optional(), fromAt: z.string().optional(), to: z.string().optional(), toAt: z.string().optional() }),
	}, (a) => result(() => svc.diff(a.machine, toTarget({ checkpoint: a.from, at: a.fromAt }), toTarget({ checkpoint: a.to, at: a.toAt }))));
	return s;
}

export function mcpHandler(svc: Service, req: Request): Promise<Response> {
	return createMcpHandler(() => server(svc), { route: "/mcp" }).fetch(req);
}
