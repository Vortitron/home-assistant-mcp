import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { AI_TOOL_CALL, AI_TOOL_LIST, namedInArgs } from "../src/ha/aiToolPolicy.js";
import { evaluateWsCommand, inferWsScope } from "../src/ha/wsPolicy.js";
import { HaApiError } from "../src/ha/restClient.js";
import { registerAiTools } from "../src/tools/aiTools.js";
import type { ToolContext } from "../src/tools/helpers.js";
import { createLogger } from "../src/logger.js";

const DIRECT = { HA_URL: "http://h", HA_TOKEN: "t", HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" };
const ON = { ...DIRECT, HA_ALLOW_AI_TOOLS: "true" };
const VOME = { VOMEHOME_TOKEN: "vh_x", VOMEHOME_INSTANCE_ID: "i1" };

function harness(env: Record<string, string>, reply: unknown) {
	const tools = new Map<string, { config: any; handler: (args: any) => Promise<CallToolResult> }>();
	const sendWsCommand = vi.fn(async () => {
		if (reply instanceof Error) throw reply;
		return reply;
	});
	const config = loadConfig(env);
	const ctx = {
		logger: createLogger("error"),
		rest: { sendWsCommand },
		instances: { currentSafety: () => config.safety }
	} as unknown as ToolContext;
	registerAiTools(
		{ registerTool: (name: string, c: unknown, handler: any) => tools.set(name, { config: c, handler }) } as unknown as McpServer,
		ctx
	);
	return { tools, sendWsCommand, run: (name: string, args = {}) => tools.get(name)!.handler(args) };
}
const text = (r: CallToolResult): string => (r.content[0] as { text: string }).text;

describe("who may run one", () => {
	const call = { type: AI_TOOL_CALL, api: "spook", tool: "tidy", args: {} };

	it("is classed like the portal does: listing reads, running writes", () => {
		expect(inferWsScope(AI_TOOL_LIST)).toBe("read");
		expect(inferWsScope(AI_TOOL_CALL)).toBe("write");
	});

	it("is off in direct mode even with config writes on, also through ha_ws_command", () => {
		const off = evaluateWsCommand(AI_TOOL_CALL, call, loadConfig(DIRECT).safety);
		expect(off.allowed).toBe(false);
		expect(off.reason).toContain("HA_ALLOW_AI_TOOLS");
		expect(evaluateWsCommand(AI_TOOL_CALL, call, loadConfig(ON).safety).allowed).toBe(true);
	});

	it("needs config writes as well as the switch", () => {
		const safety = loadConfig({ ...ON, HA_ALLOW_CONFIG_WRITE: "false" }).safety;
		expect(evaluateWsCommand(AI_TOOL_CALL, call, safety).allowed).toBe(false);
	});

	it("leaves it to the key through Vome, unless switched off here", () => {
		expect(loadConfig(VOME).safety.allowAiTools).toBe(true);
		expect(loadConfig({ ...VOME, HA_ALLOW_AI_TOOLS: "false" }).safety.allowAiTools).toBe(false);
	});

	// The portal's table, tests/test_ha_tools_tick.py: keep them in step.
	it.each([
		{ entity_id: "lock.front_door" },
		{ entity_id: ["light.hall", "LOCK.Front_Door"] },
		{ steps: [{ then: { action: "lock.unlock" } }] },
		{ "lock.front_door": { state: "unlocked" } },
		{ template: "{{ states('lock.front_door') }}" },
		{ domain: "lock", service: "unlock" },
		{ filter: { domains: ["light", "lock"] } }
	])("refuses arguments that name a lock: %o", (args) => {
		const decision = evaluateWsCommand(AI_TOOL_CALL, { ...call, args }, loadConfig(ON).safety);
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("lock");
	});

	it.each([
		{},
		{ name: "Unlock the potential of my deadlock.now" },
		{ entity_id: "light.lock" },
		{ path: "sensor.lock.battery" },
		{ text: "The lock. Then more." },
		{ lock: true }
	])("lets through what only looks like one: %o", (args) => {
		expect(evaluateWsCommand(AI_TOOL_CALL, { ...call, args }, loadConfig(ON).safety).allowed).toBe(true);
	});

	it("needs the radio switch for a radio action", () => {
		const args = { action: "zha.permit" };
		expect(namedInArgs(args)).toContainEqual(["zha", "permit"]);
		expect(evaluateWsCommand(AI_TOOL_CALL, { ...call, args }, loadConfig(ON).safety).reason).toContain("HA_ALLOW_RADIO");
		const both = loadConfig({ ...ON, HA_ALLOW_RADIO: "true" }).safety;
		expect(evaluateWsCommand(AI_TOOL_CALL, { ...call, args }, both).allowed).toBe(true);
	});
});

describe("ha_list_ai_tools", () => {
	it("asks for the sets, one set, or one tool", async () => {
		const { run, sendWsCommand } = harness(DIRECT, { apis: [] });
		await run("ha_list_ai_tools");
		await run("ha_list_ai_tools", { api: "knx" });
		await run("ha_list_ai_tools", { api: "knx", tool: "read" });
		expect(sendWsCommand.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
			{ type: AI_TOOL_LIST },
			{ type: AI_TOOL_LIST, api: "knx" },
			{ type: AI_TOOL_LIST, api: "knx", tool: "read" }
		]);
		expect((await run("ha_list_ai_tools", { tool: "read" })).isError).toBe(true);
	});

	it.each([new HaApiError("Unknown command.", 501, ""), new Error("unknown_command: Unknown command.")])(
		"says what to update when the home does not know the command: %s",
		async (error) => {
			const { run } = harness(ON, error);
			for (const name of ["ha_list_ai_tools", "ha_call_ai_tool"]) {
				const reply = await run(name, { api: "a", tool: "b" });
				expect(reply.isError).toBe(true);
				expect(text(reply)).toContain("0.9.75");
			}
		}
	);
});

describe("ha_call_ai_tool", () => {
	const ARGS = { api: "spook", tool: "tidy", args: { target: "x" } };

	it("sends nothing when it is not allowed", async () => {
		const { run, sendWsCommand } = harness(DIRECT, {});
		expect((await run("ha_call_ai_tool", ARGS)).isError).toBe(true);
		expect(sendWsCommand).not.toHaveBeenCalled();
	});

	it("passes confirm on only when it was given", async () => {
		const { run, sendWsCommand } = harness(ON, { status: "needs_confirm", tool: { name: "tidy" } });
		const first = await run("ha_call_ai_tool", ARGS);
		expect(text(first)).toContain("Nothing has run");
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: AI_TOOL_CALL, ...ARGS });
		await run("ha_call_ai_tool", { ...ARGS, confirm: true });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: AI_TOOL_CALL, ...ARGS, confirm: true });
	});

	it.each([
		[{ status: "done", error: false, data: { ok: 1 } }, false, "ok"],
		[{ status: "done", error: true, data: { error: "no bus" } }, true, "no bus"],
		[{ status: "raised", error: "HomeAssistantError: down" }, true, "down"],
		[{ status: "running", waited: 25 }, false, "Do not run it again"],
		[{ surprise: 1 }, true, "does not understand"]
	])("tells the outcomes apart: %o", async (reply, isError, contains) => {
		const result = await harness(ON, reply).run("ha_call_ai_tool", ARGS);
		expect(Boolean(result.isError)).toBe(isError);
		expect(text(result)).toContain(contains);
	});

	it("passes the portal's refusal on in its own words", async () => {
		const refusal = new HaApiError("needs this key's \"Use other integrations' AI tools\" tick (ha:tools)", 403, "");
		const result = await harness(VOME, refusal).run("ha_call_ai_tool", ARGS);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("ha:tools");
	});
});
