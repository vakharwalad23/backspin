// What an AI agent sees: backspin's MCP tools over plain JSON-RPC. Every exec checkpoints first and
// returns that checkpoint, so the agent can ask what a step changed (diff) and take it back (rewind).
// Point an MCP client at the same endpoint instead: README, MCP.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/mcp-agent.ts
import { BASE, authHeaders, deleteMachine, type DiffEntry, type ExecResult, type Machine } from "./client.ts";

let nextId = 1;
async function rpc(method: string, params: object): Promise<unknown> {
	const res = await fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: { ...authHeaders, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
		body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
	});
	const text = await res.text();
	// Streamable HTTP may answer as JSON or as one server-sent event.
	const payload = res.headers.get("content-type")?.includes("text/event-stream")
		? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")
		: text;
	const msg = JSON.parse(payload) as { result?: unknown; error?: { message: string } };
	if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
	return msg.result;
}

async function tool<T>(name: string, args: object): Promise<T> {
	const r = (await rpc("tools/call", { name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
	if (r.isError) throw new Error(`${name}: ${r.content[0]?.text}`);
	console.log(`-> ${name}(${JSON.stringify(args)})`);
	return JSON.parse(r.content[0]?.text ?? "null") as T;
}

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "example-agent", version: "0" } });
const { tools } = (await rpc("tools/list", {})) as { tools: Array<{ name: string }> };
console.log(`tools: ${tools.map((t) => t.name).join(", ")}\n`);

const m = await tool<Machine>("machine_create", { name: "mcp-agent" });
try {
	await tool<ExecResult>("exec", { machine: m.id, cmd: "mkdir -p /work && seq 1 5 > /work/input && printf 'sum: ' > /work/report" });
	const risky = await tool<ExecResult>("exec", { machine: m.id, cmd: "awk '{ s += $1 } END { print s }' /work/input >> /work/report; rm -rf /work/input /etc/apk" });
	console.log(`   checkpoint before that step: ${risky.checkpoint}`);

	const { entries } = await tool<{ entries: DiffEntry[] }>("diff", { machine: m.id, from: risky.checkpoint });
	const removed = entries.filter((e) => e.change === "removed").map((e) => e.path);
	console.log(`   the step removed ${removed.length} paths, including ${removed.slice(0, 3).join(", ")}; that was not the task`);

	await tool("rewind", { machine: m.id, checkpoint: risky.checkpoint });
	await tool<ExecResult>("exec", { machine: m.id, cmd: "awk '{ s += $1 } END { print s }' /work/input >> /work/report" });
	const report = await tool<ExecResult>("exec", { machine: m.id, cmd: "cat /work/report; test -d /etc/apk && echo 'apk: intact'" });
	console.log(`\n${report.stdout}`);
} finally {
	await deleteMachine(m.id);
}
