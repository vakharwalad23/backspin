// Drives the web UI in a headless Chrome against a running backspin: create, terminal, checkpoint, timeline, diff, rewind, share.
//   BACKSPIN_URL=... BACKSPIN_KEY=... [CHROME=/path/to/chrome] node scripts/smoke.ts [screenshot.png]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";

const base = process.env.BACKSPIN_URL ?? "http://localhost:8787";
const key = process.env.BACKSPIN_KEY ?? "";
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shot = process.argv[2];

const out = (p: Page) => p.$eval("#out", (e) => e.textContent ?? "");
const rows = (p: Page) => p.$eval(".xterm-rows", (e) => e.textContent ?? "");

async function typeLine(p: Page, line: string): Promise<void> {
	// The guest's prompt reads the terminal's cursor-position reply; keys typed in that instant are eaten.
	await new Promise((r) => setTimeout(r, 1500));
	await p.focus(".xterm-helper-textarea");
	await p.keyboard.type(line);
	await p.keyboard.press("Enter");
}

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: mkdtempSync(join(tmpdir(), "backspin-ui-")) });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
const step = async (name: string, fn: () => Promise<unknown>) => {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)} | out: ${await out(page).catch(() => "")}`);
		if (shot) await page.screenshot({ path: shot });
		await browser.close();
		process.exit(1);
	}
};
const until = (fn: () => boolean, timeout = 60_000) => page.waitForFunction(fn, { timeout });
const terminalHas = (text: string) =>
	page.waitForFunction(`(document.querySelector(".xterm-rows")?.textContent ?? "").includes(${JSON.stringify(text)})`, { timeout: 30_000 });

await step("page loads and takes the key", async () => {
	await page.goto(base, { waitUntil: "networkidle0" });
	await page.type("#key", key);
	await page.click("#keyform button");
});
await step("creates a machine and opens its terminal", async () => {
	await page.click("#new");
	await until(() => (document.querySelector("#out")?.textContent ?? "").startsWith("created"));
	await terminalHas("⇒");
});
await step("runs a command in the terminal", async () => {
	await typeLine(page, "echo ui-$((40+2)) > /root/ui.txt; cat /root/ui.txt");
	await terminalHas("ui-42");
});
await step("checkpoints and draws it on the timeline", async () => {
	await page.click("#cp");
	await until(() => (document.querySelector("#out")?.textContent ?? "").startsWith("checkpoint"));
	if ((await page.$$(".dot")).length < 2) throw new Error("expected at least two checkpoints on the timeline");
});
await step("diffs the picked checkpoint against now", async () => {
	await typeLine(page, "mv /root/ui.txt /tmp/ui.txt; echo moved-away");
	await terminalHas("moved-away");
	await page.click(".dot:last-child");
	await page.click("#diff");
	await until(() => /disk chunks changed/.test(document.querySelector("#out")?.textContent ?? ""));
	if (!(await out(page)).includes("removed  /root/ui.txt")) throw new Error("diff did not list /root/ui.txt as removed");
});
await step("scrubs back and rewinds", async () => {
	const dots = await page.$$(".dot");
	await dots[dots.length - 2]?.click();
	await page.click("#rewind");
	await until(() => (document.querySelector("#out")?.textContent ?? "").startsWith("rewound"), 90_000);
	await terminalHas("⇒");
	await typeLine(page, "cat /root/ui.txt && echo is-back");
	await terminalHas("is-back");
	await page.$eval("#scrub", (e) => {
		(e as HTMLInputElement).value = "0";
		e.dispatchEvent(new Event("input"));
	});
	if (!(await page.$eval("#scrubinfo", (e) => e.textContent ?? "")).includes("boot")) throw new Error("scrubbing to the start did not pick the boot checkpoint");
});
await step("shares a moment as a link", async () => {
	await page.click("#share");
	await until(() => (document.querySelector("#out")?.textContent ?? "").includes("/s/"));
});
if (shot) await page.screenshot({ path: shot });
console.log(errors.length ? `page errors: ${errors.join("; ")}` : `terminal: ${(await rows(page)).slice(-60)}`);
await browser.close();
process.exit(errors.length ? 1 : 0);
