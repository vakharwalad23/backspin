import { DurableObject } from "cloudflare:workers";

export class SqlTestObject extends DurableObject {}

export default { fetch: () => new Response("core tests") };
