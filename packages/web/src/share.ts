import { mountTerminal } from "./term.ts";

const shareId = location.pathname.split("/")[2] ?? "";
const about = document.getElementById("about") as HTMLElement;

async function main(): Promise<void> {
	const info = await fetch(`/s/${shareId}/info`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`share: ${r.status}`)))) as { at: number; label: string | null };
	const fork = await fetch(`/s/${shareId}/forks`, { method: "POST" }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`fork: ${r.status}`)))) as { fork: string; expiresMs: number };
	about.textContent = `Moment from ${new Date(info.at).toLocaleString()}${info.label ? ` (${info.label})` : ""}. Your fork expires at ${new Date(fork.expiresMs).toLocaleTimeString()}.`;
	const t = mountTerminal(document.getElementById("term") as HTMLElement, () => {});
	t.connect(`/s/${shareId}/forks/${fork.fork}/terminal`, ["backspin"]);
}

main().catch((e: unknown) => {
	about.textContent = `Could not open this moment: ${e instanceof Error ? e.message : String(e)}`;
});
