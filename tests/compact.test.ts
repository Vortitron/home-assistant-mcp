import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../src/config.js";
import { createToolContext } from "../src/context.js";
import { createLogger } from "../src/logger.js";
import { ToolUsage, withToolUsage } from "../src/cli/toolUsage.js";
import {
	CHANGE_TOOL,
	collectTools,
	createToolSearch,
	FIND_TOOL,
	READ_TOOL,
	registerCompactTools,
	registerTools,
	wantsCompact
} from "../src/tools/compact.js";
import type { ToolContext } from "../src/tools/helpers.js";

type Reply = { content: { type: string; text: string }[]; isError?: boolean };

function context(rest: Record<string, unknown> = {}, env: Record<string, string> = {}): ToolContext {
	const ctx = createToolContext(
		loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "tok", ...env }),
		createLogger("error")
	);
	Object.assign(ctx.rest, rest);
	return ctx;
}

async function connect(setup: (server: McpServer) => void): Promise<Client> {
	const server = new McpServer({ name: "test", version: "1" });
	setup(server);
	const [near, far] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "1" });
	await Promise.all([server.connect(far), client.connect(near)]);
	return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<Reply> =>
	(await client.callTool({ name, arguments: args })) as unknown as Reply;
const text = (reply: Reply): string => reply.content[0]?.text ?? "";

describe("compact mode", () => {
	it("lists three small tools, and only the reading ones as read-only", async () => {
		const client = await connect((server) => registerTools(server, context(), { compact: true }));
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual([FIND_TOOL, READ_TOOL, CHANGE_TOOL]);
		expect(tools.map((t) => t.annotations?.readOnlyHint)).toEqual([true, true, false]);
		// The point of it: about 2 KB, where the full list is over 250.
		expect(JSON.stringify(tools).length).toBeLessThan(3_000);
	});

	it("leaves the full list alone unless asked", async () => {
		const client = await connect((server) => registerTools(server, context()));
		const { tools } = await client.listTools();
		expect(tools.length).toBeGreaterThan(150);
		expect(tools.some((t) => t.name === FIND_TOOL)).toBe(false);
	});

	it("names every tool of the full list, each under the one that runs it", async () => {
		const full = (await (await connect((server) => registerTools(server, context()))).listTools()).tools;
		const client = await connect((server) => registerTools(server, context(), { compact: true }));
		const [, reading = "", changing = ""] = text(await call(client, FIND_TOOL)).split("\n\n");
		const names = (line: string): string[] => line.slice(line.indexOf(": ") + 2).split(", ").sort();
		const expected = (readOnly: boolean): string[] =>
			full.filter((t) => (t.annotations?.readOnlyHint === true) === readOnly).map((t) => t.name).sort();
		expect(names(reading)).toEqual(expected(true));
		expect(names(changing)).toEqual(expected(false));
	});

	it("runs a reading tool, stamped like any other", async () => {
		const hall = { entity_id: "light.hall", state: "on", attributes: {} };
		const rest = { getState: async () => hall, getStates: async () => [hall] };
		const client = await connect((server) => registerTools(server, context(rest), { compact: true }));
		const reply = await call(client, READ_TOOL, { name: "ha_get_state", arguments: { entity_ids: ["light.hall"] } });
		expect(reply.isError).toBeFalsy();
		expect(text(reply)).toContain("light.hall");
		expect(text(reply)).toContain(`"state": "on"`);
	});

	it("refuses to change anything through the reading tool", async () => {
		const callService = vi.fn();
		const client = await connect((server) =>
			registerTools(server, context({ callService }, { HA_ALLOW_WRITE: "true" }), { compact: true })
		);
		const args = { name: "ha_call_service", arguments: { domain: "light", service: "turn_on", target: { entity_id: "light.hall" } } };
		const reply = await call(client, READ_TOOL, args);
		expect(reply.isError).toBe(true);
		expect(text(reply)).toContain(CHANGE_TOOL);
		expect(callService).not.toHaveBeenCalled();
	});

	it("keeps the tools' own write guard", async () => {
		const callService = vi.fn();
		const client = await connect((server) => registerTools(server, context({ callService }), { compact: true }));
		const reply = await call(client, CHANGE_TOOL, {
			name: "ha_call_service",
			arguments: { domain: "light", service: "turn_on", target: { entity_id: "light.hall" } }
		});
		expect(reply.isError).toBe(true);
		expect(callService).not.toHaveBeenCalled();
	});

	it("does not save when check_only is misspelt", async () => {
		const upsertAutomationConfig = vi.fn();
		const client = await connect((server) =>
			registerTools(
				server,
				context({ upsertAutomationConfig }, { HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" }),
				{ compact: true }
			)
		);
		const reply = await call(client, CHANGE_TOOL, {
			name: "ha_set_automation",
			arguments: { automation_id: "a", config: {}, checkOnly: true }
		});
		expect(reply.isError).toBe(true);
		expect(text(reply)).toMatch(/Nothing was run.*checkOnly/);
		expect(text(reply)).toContain("check_only");
		expect(upsertAutomationConfig).not.toHaveBeenCalled();
	});

	it("suggests names for a tool that does not exist", async () => {
		const client = await connect((server) => registerTools(server, context(), { compact: true }));
		const reply = await call(client, READ_TOOL, { name: "ha_get_automations" });
		expect(reply.isError).toBe(true);
		expect(text(reply)).toContain("ha_get_automation");
	});
});

describe("registerCompactTools", () => {
	const seen: unknown[] = [];
	const setup = (server: McpServer): void => {
		const collected = collectTools(server);
		collected.server.registerTool(
			"ha_typed",
			{ inputSchema: { n: z.number().default(7) }, annotations: { readOnlyHint: true } },
			async (args) => {
				seen.push(args);
				return { content: [] };
			}
		);
		collected.server.registerTool("ha_bare", { annotations: { readOnlyHint: true } }, async (extra) => {
			seen.push("signal" in extra);
			return { content: [] };
		});
		registerCompactTools(server, collected.tools);
	};

	it("checks arguments and fills defaults, takes them as JSON text, and calls a bare tool without any", async () => {
		const client = await connect(setup);
		await call(client, READ_TOOL, { name: "ha_typed" });
		await call(client, READ_TOOL, { name: "ha_typed", arguments: '{"n": 3}' });
		await call(client, READ_TOOL, { name: "ha_bare" });
		expect(seen).toEqual([{ n: 7 }, { n: 3 }, true]);
		expect((await call(client, READ_TOOL, { name: "ha_typed", arguments: { n: "x" } })).isError).toBe(true);
		expect((await call(client, READ_TOOL, { name: "ha_typed", arguments: "n=3" })).isError).toBe(true);
		expect(seen).toHaveLength(3);
	});

	it("holds JSON text to the same size limit as an object", async () => {
		const client = await connect(setup);
		const reply = await call(client, READ_TOOL, {
			name: "ha_typed",
			arguments: JSON.stringify({ n: new Array(100_001).fill(0) })
		});
		expect(text(reply)).toMatch(/more than 100000 elements/);
	});
});

describe("usage count in compact mode", () => {
	it("counts a tool once, under its own name", async () => {
		const usage = new ToolUsage();
		const hall = { entity_id: "light.hall", state: "on", attributes: {} };
		const rest = { getState: async () => hall, getStates: async () => [hall] };
		const client = await connect((server) =>
			registerTools(server, context(rest), { compact: true, count: (s) => withToolUsage(s, usage) })
		);
		await call(client, FIND_TOOL, { query: "state" });
		await call(client, READ_TOOL, { name: "ha_get_state", arguments: { entity_ids: ["light.hall"] } });
		expect(usage.flush()).toMatch(/2 total; ha_find_tools=1, ha_get_state=1$/);
	});
});

describe("tool search", () => {
	const collected = collectTools({} as McpServer);
	registerTools(collected.server, context());
	const search = createToolSearch(collected.tools);

	/** Everyday wording, and a tool that has to be among the four described in full. */
	it.each([
		["turn on the kitchen light", "ha_call_service"],
		["dim the lamp", "ha_call_service"],
		["which lights are on", "ha_list_entities"],
		["sensor history", "ha_get_history"],
		["edit automation", "ha_set_automation"],
		["delete an old automation", "ha_delete_automation"],
		["why did my automation not run", "ha_get_trace"],
		["add a card to a dashboard", "ha_save_dashboard"],
		["picture of the dashboard", "ha_dashboard_screenshot"],
		["put a device in a room", "ha_update_device"],
		["pair a zigbee device", "ha_radio_pair"],
		["flash esphome device", "esphome_upload"],
		["change a node-red flow", "nodered_update_flow"],
		["undo the last change", "vome_undo_change"],
		["list integrations", "ha_list_config_entries"]
	])("finds the tool for '%s'", (query, wanted) => {
		expect(search(query).slice(0, 4).map((tool) => tool.name)).toContain(wanted);
	});

	it("names the everyday tools in every reply, even with nothing found", async () => {
		const client = await connect((server) => registerTools(server, context(), { compact: true }));
		for (const query of ["repairs", "xyzzy"]) {
			expect(text(await call(client, FIND_TOOL, { query }))).toContain("For everyday use: ha_list_entities");
		}
	});
});

describe("wantsCompact", () => {
	it("is on for 'compact' only", () => {
		expect(["compact", " Compact "].map(wantsCompact)).toEqual([true, true]);
		expect([null, undefined, "", "full", "1"].map(wantsCompact)).toEqual([false, false, false, false, false]);
	});
});
