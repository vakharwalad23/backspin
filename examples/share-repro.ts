// Turn a bug into a link: freeze the broken moment, share it, and let whoever opens it poke at their
// own short-lived copy. The second half plays the recipient: fork the share and type into its shell.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/share-repro.ts
import { BASE, api, checkpoint, createMachine, deleteMachine, run, type Share } from "./client.ts";

/** Types `line` into a terminal websocket and resolves with what it printed once `until` shows up. */
function typeInto(path: string, protocols: string[], line: string, until: RegExp): Promise<string> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(BASE.replace(/^http/, "ws") + path, protocols);
		ws.binaryType = "arraybuffer";
		let out = "", typed = false;
		const timer = setTimeout(() => (ws.close(), reject(new Error(`no ${until} in: ${out.slice(-300)}`))), 60_000);
		ws.onmessage = (e) => {
			const chunk = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
			// The guest's shell asks where the cursor is; a real terminal answers that itself.
			if (chunk.includes("\x1b[6n")) ws.send(new TextEncoder().encode("\x1b[24;80R"));
			out += chunk;
			if (!typed) {
				typed = true;
				setTimeout(() => ws.send(new TextEncoder().encode(`${line}\n`)), 1500);
			}
			if (until.test(out)) {
				clearTimeout(timer);
				ws.close();
				resolve(out);
			}
		};
		ws.onerror = () => (clearTimeout(timer), reject(new Error("terminal websocket error")));
	});
}

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");

const m = await createMachine("share-repro");
try {
	// The "bug": a service whose config has a typo, and a script that shows the failure.
	await run(m.id, [
		"mkdir -p /srv/app",
		"printf 'port = 8080\\nworkers = four\\n' > /srv/app/app.conf",
		"printf '#!/bin/sh\\nworkers=$(sed -n \"s/^workers = //p\" /srv/app/app.conf)\\ncase $workers in *[!0-9]*) echo \"error: workers must be a number, got $workers\"; exit 1;; esac\\necho ok\\n' > /srv/app/check.sh",
		"chmod +x /srv/app/check.sh",
	].join(" && "));
	const moment = await checkpoint(m.id, "bug: check.sh rejects app.conf");
	const share = await api<Share>("POST", `/v1/machines/${m.id}/shares`, { checkpoint: moment.id, ttlMinutes: 60 });
	console.log(`share this link (valid 60 min; each visitor gets a private copy): ${share.url}\n`);

	// The recipient: no key needed, the link is the secret.
	const res = await fetch(`${BASE}/s/${share.id}/forks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ttlSeconds: 300 }) });
	const fork = (await res.json()) as { fork: string };
	const out = await typeInto(`/s/${share.id}/forks/${fork.fork}/terminal`, ["backspin"],
		"/srv/app/check.sh; sed -i 's/four/4/' /srv/app/app.conf; /srv/app/check.sh; echo fixed-$((40+2))", /fixed-42\r?\n/);
	console.log(`the recipient's own copy:\n${plain(out).split("\n").filter((l) => /error:|^ok|fixed-42/.test(l)).join("\n")}\n`);

	const original = await run(m.id, "/srv/app/check.sh");
	console.log(`the original is untouched: ${original.stdout.trim()}`);
	await api("DELETE", `/v1/shares/${share.id}`);
} finally {
	await deleteMachine(m.id);
}
