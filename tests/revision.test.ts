import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createToolContext } from "../src/context.js";
import { HaApiError } from "../src/ha/restClient.js";
import { createLogger } from "../src/logger.js";
import { collectTools } from "../src/tools/compact.js";
import { registerAllTools } from "../src/tools/index.js";
import { revisionOf } from "../src/tools/revision.js";

function harness(rest: Record<string, unknown>) {
	const ctx = createToolContext(
		loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "t", HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" }),
		createLogger("error")
	);
	Object.assign(ctx.rest, { getStates: async () => [], ...rest });
	const collected = collectTools({} as McpServer);
	registerAllTools(collected.server, ctx);
	return async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
		collected.tools.get(name)!.handler(args, {});
}
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

describe("revisionOf", () => {
	it("ignores key order, not list order or values", () => {
		expect(revisionOf({ a: 1, b: { c: [1, 2], d: 3 } })).toBe(revisionOf({ b: { d: 3, c: [1, 2] }, a: 1 }));
		expect(revisionOf({ a: [1, 2] })).not.toBe(revisionOf({ a: [2, 1] }));
		expect(revisionOf({ a: 1 })).not.toBe(revisionOf({ a: 2 }));
	});
});

/** Each kind: how it is read, how it is saved, and the client calls underneath. */
const before = { alias: "Old", name: "Old", entities: { "light.a": "on" } };
const after = { ...before, icon: "mdi:new" };

describe.each([
	{ kind: "automation", read: ["ha_get_automation", { automation: "x" }], save: ["ha_set_automation", { automation_id: "x", config: before }], get: "getAutomationConfig", put: "upsertAutomationConfig" },
	{ kind: "script", read: ["ha_get_script", { script: "x" }], save: ["ha_set_script", { script_id: "x", config: before }], get: "getScriptConfig", put: "upsertScriptConfig" },
	{ kind: "scene", read: ["ha_get_scene", { scene: "x" }], save: ["ha_set_scene", { scene_id: "x", config: before }], get: "getSceneConfig", put: "upsertSceneConfig" }
] as const)("if_revision on a $kind", ({ read, save, get, put }) => {
	it("saves when it is as it was read, and refuses when it changed", async () => {
		const reading = vi.fn(async () => before as Record<string, unknown>);
		const writing = vi.fn(async () => ({ result: "ok" }));
		const call = harness({ [get]: reading, [put]: writing });
		const { revision } = JSON.parse(textOf(await call(read[0], read[1])));
		expect(revision).toMatch(/^[0-9a-f]{12}$/);

		expect((await call(save[0], { ...save[1], if_revision: revision })).isError).toBeFalsy();
		expect(writing).toHaveBeenCalledTimes(1);

		reading.mockResolvedValue(after);
		const refused = await call(save[0], { ...save[1], if_revision: revision });
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toMatch(new RegExp(`Nothing was saved.*${read[0]}`));
		expect(writing).toHaveBeenCalledTimes(1);
	});

	it("reads nothing extra and saves over a change when not asked", async () => {
		const reading = vi.fn(async () => after);
		const writing = vi.fn(async () => ({ result: "ok" }));
		const call = harness({ [get]: reading, [put]: writing });
		expect((await call(save[0], save[1])).isError).toBeFalsy();
		expect(reading).not.toHaveBeenCalled();
		expect(writing).toHaveBeenCalledOnce();
	});

	it("does not bring back one deleted since", async () => {
		const writing = vi.fn();
		const gone = async (): Promise<never> => {
			throw new HaApiError("not found", 404, "");
		};
		const result = await harness({ [get]: gone, [put]: writing })(save[0], { ...save[1], if_revision: "abcabcabcabc" });
		expect(textOf(result)).toMatch(/no longer exists/);
		expect(writing).not.toHaveBeenCalled();
	});
});

describe("if_revision on a dashboard", () => {
	it("refuses a save over a change, and saves when it matches", async () => {
		let config: unknown = { views: [1] };
		const saved: unknown[] = [];
		const call = harness({
			sendWsCommand: async (command: { type: string; config?: unknown }) => {
				if (command.type === "lovelace/config/save") saved.push(command.config);
				return config;
			}
		});
		const { revision } = JSON.parse(textOf(await call("ha_get_dashboard", { url_path: "a-b" })));
		const save = { url_path: "a-b", config: { views: [2] }, if_revision: revision };
		config = { views: [1, 1] };
		expect((await call("ha_save_dashboard", save)).isError).toBe(true);
		expect(saved).toEqual([]);
		config = { views: [1] };
		expect((await call("ha_save_dashboard", save)).isError).toBeFalsy();
		expect(saved).toEqual([{ views: [2] }]);
	});
});
