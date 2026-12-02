// Run a web server inside a machine and reach it from outside through the port proxy; then change
// the site and rewind it, server process included, without restarting anything.
//   BACKSPIN_URL=... BACKSPIN_KEY=... node examples/preview-server.ts
import { BASE, api, authHeaders, checkpoint, createMachine, deleteMachine, rewind, run } from "./client.ts";

// A dependency-free server: busybox nc runs serve.sh per connection, which answers with /srv/index.html as it is now.
const SERVE_SH = "#!/bin/sh\nread -r request\nprintf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\nConnection: close\\r\\n\\r\\n'\ncat /srv/index.html\n";

const m = await createMachine("preview-server");
const page = async () => {
	const res = await fetch(`${BASE}/v1/machines/${m.id}/ports/8080/`, { headers: authHeaders });
	return `${res.status} ${(await res.text()).trim()}`;
};
try {
	await run(m.id, "mkdir -p /srv && echo '<h1>v1: hello</h1>' > /srv/index.html && cat > /srv/serve.sh && chmod +x /srv/serve.sh", { stdin: SERVE_SH });
	await api("POST", `/v1/machines/${m.id}/jobs`, { cmd: "nc -lk -p 8080 -e /srv/serve.sh" });
	await new Promise((done) => setTimeout(done, 1000));
	console.log(`GET ${BASE}/v1/machines/${m.id}/ports/8080/ (with your key)\n  ${await page()}`);

	const v1 = await checkpoint(m.id, "v1 live");
	await run(m.id, "echo '<h1>v2: redesigned</h1>' > /srv/index.html");
	console.log(`after editing the site\n  ${await page()}`);

	await rewind(m.id, v1.id);
	console.log(`after rewinding to "${v1.label}" (the server was running in that moment, so it still is)\n  ${await page()}`);
} finally {
	await deleteMachine(m.id);
}
