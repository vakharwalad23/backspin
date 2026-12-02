import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { threadResponse, toRequest } from "../src/http.ts";

const msg = (url: string, headers: Record<string, string>, method = "GET") => ({ url, headers, method }) as unknown as IncomingMessage;

describe("node host http", () => {
	it("turns a malformed request into null instead of throwing", () => {
		expect(toRequest(msg("http://x/", { host: "localhost:9090" }), false)).toBeNull();
		expect(toRequest(msg("/", { host: "bad host" }), false)).toBeNull();
		expect(toRequest(msg("/", { host: "localhost" }, "TRACE"), false)).toBeNull();
		expect(toRequest(msg("/v1/machines?x=1", { host: "localhost:9090", authorization: "Bearer k" }), false)?.url).toBe("http://localhost:9090/v1/machines?x=1");
	});

	it("gives null-body statuses no body", () => {
		for (const status of [204, 205, 304]) expect(threadResponse(status, [], new ArrayBuffer(3)).body).toBeNull();
		expect(threadResponse(200, [["x-a", "1"]], new TextEncoder().encode("hi").buffer).headers.get("x-a")).toBe("1");
		expect(threadResponse(42, [], new ArrayBuffer(0)).status).toBe(502);
	});
});
