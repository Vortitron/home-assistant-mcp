import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { createVomeHomeClient, type VomeHomeClient } from "../src/vomehome/client.js";
import type { HaRestClient } from "../src/ha/restClient.js";
import type { HaWsClient } from "../src/ha/wsClient.js";
import { createUnavailableEsphomeClient } from "../src/esphome/client.js";
import { createNodeRedClient } from "../src/nodered/client.js";
import { createInstanceManager } from "../src/vomehome/instances.js";
import { NEEDS_VOME, registerChangeTools } from "../src/tools/changes.js";
import type { ToolContext } from "../src/tools/helpers.js";

/*
 * Undo lives in Vome's broker: every change any key makes is kept undoable
 * there, whichever client made it. These tools are the agent's view of it.
 */

const logger = createLogger("error");
type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;
const BROKERED = { VOMEHOME_API_URL: "https://vome.io", VOMEHOME_TOKEN: "vh_test", VOMEHOME_INSTANCE_ID: "home-1" };
const CHANGE = "0123456789abcdef0123456789abcdef";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

class FakeServer {
	readonly tools = new Map<string, Handler>();
	registerTool(name: string, _config: unknown, handler: Handler): void {
		this.tools.set(name, handler);
	}
	async call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
		const handler = this.tools.get(name);
		if (!handler) throw new Error(`tool not registered: ${name}`);
		return handler(args, {});
	}
}

function textOf(result: CallToolResult): string {
	const first = result.content[0];
	return first && first.type === "text" ? first.text : "";
}

function harness(env: Record<string, string>, vomehome?: Partial<VomeHomeClient>): FakeServer {
	const config = loadConfig(env);
	const instances = createInstanceManager(config, logger, {} as unknown as HaRestClient);
	const ctx: ToolContext = {
		config,
		logger,
		rest: instances.rest,
		ws: {} as unknown as HaWsClient,
		esphome: createUnavailableEsphomeClient(),
		nodered: createNodeRedClient(config, logger),
		vomehome: (vomehome ?? createVomeHomeClient(config, logger)) as VomeHomeClient,
		instances
	};
	const server = new FakeServer();
	registerChangeTools(server as unknown as McpServer, ctx);
	return server;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("vome change client", () => {
	it("lists with the filters as query parameters and undoes by POST", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ changes: [] }));
		vi.stubGlobal("fetch", fetchMock);
		const client = createVomeHomeClient(loadConfig(BROKERED), logger);
		await client.listChanges("home-1", { key: "mine", kind: "automation", limit: 5 });
		await client.undoChange("home-1", CHANGE, true);
		const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
		expect(calls[0][0]).toBe("https://vome.io/api/v1/instances/home-1/ha/changes?key=mine&kind=automation&limit=5");
		expect(calls[1][0]).toBe(`https://vome.io/api/v1/instances/home-1/ha/changes/${CHANGE}/undo`);
		expect(calls[1][1].method).toBe("POST");
		expect(JSON.parse(String(calls[1][1].body))).toEqual({ force: true });
	});

	it("hands back a refusal's reason and versions instead of throwing", async () => {
		const refusal = { error: "This has changed again since.", changed_since: true, now: { alias: "B" } };
		vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(refusal, 409)));
		const result = await createVomeHomeClient(loadConfig(BROKERED), logger).undoChange("home-1", CHANGE);
		expect(result).toEqual({ ok: false, status: 409, ...refusal });
	});
});

describe("vome change tools", () => {
	it("registers vome_list_changes and vome_undo_change", () => {
		expect([...harness(BROKERED).tools.keys()].sort()).toEqual(["vome_list_changes", "vome_undo_change"]);
	});

	it("says undo needs Vome on a direct connection", async () => {
		const listChanges = vi.fn();
		const server = harness({ HA_URL: "http://ha.local:8123", HA_TOKEN: "tok" }, { listChanges });
		for (const name of ["vome_list_changes", "vome_undo_change"]) {
			const result = await server.call(name, { change_id: CHANGE });
			expect(result.isError).toBe(true);
			expect(textOf(result)).toBe(NEEDS_VOME);
		}
		expect(listChanges).not.toHaveBeenCalled();
	});

	it("lists the active home's changes with the filters given", async () => {
		const listChanges = vi.fn(async () => ({ changes: [{ id: CHANGE, summary: "Changed automation a1" }] }));
		const result = await harness(BROKERED, { listChanges }).call("vome_list_changes", { kind: "automation", key: "mine" });
		expect(result.isError).toBeUndefined();
		expect(listChanges).toHaveBeenCalledWith("home-1", { key: "mine", kind: "automation", target: undefined, limit: undefined });
		expect(JSON.parse(textOf(result)).changes[0].summary).toBe("Changed automation a1");
	});

	it("passes force through and reports a refusal as an error with its versions", async () => {
		const undoChange = vi.fn(async () => ({
			ok: false,
			status: 409,
			error: "This has changed again since.",
			now: { alias: "B" },
			left_by_this_change: { alias: "A" }
		}));
		const server = harness(BROKERED, { undoChange });
		const refused = await server.call("vome_undo_change", { change_id: CHANGE });
		expect(undoChange).toHaveBeenLastCalledWith("home-1", CHANGE, false);
		expect(refused.isError).toBe(true);
		expect(JSON.parse(textOf(refused)).left_by_this_change).toEqual({ alias: "A" });

		undoChange.mockResolvedValueOnce({ ok: true, undone: CHANGE } as never);
		const done = await server.call("vome_undo_change", { change_id: CHANGE, force: true });
		expect(undoChange).toHaveBeenLastCalledWith("home-1", CHANGE, true);
		expect(done.isError).toBeUndefined();
	});

	it("keeps to the local limit on config writes", async () => {
		const undoChange = vi.fn();
		const server = harness({ ...BROKERED, HA_ALLOW_CONFIG_WRITE: "false" }, { undoChange });
		const result = await server.call("vome_undo_change", { change_id: CHANGE });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/^Refused: /);
		expect(undoChange).not.toHaveBeenCalled();
	});
});
