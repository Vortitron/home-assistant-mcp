import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../src/config.js";
import { createToolContext } from "../src/context.js";
import { createLogger } from "../src/logger.js";
import { createRulesKeeper, formatRules, RULES_REFRESH_MS, withOwnerRules, type RulesKeeper } from "../src/rules/ownerRules.js";

const logger = createLogger("error");
const rules = (account = "", key = "", keyName = "") => ({ account, key, keyName });

function call(keeper: RulesKeeper | undefined, handler: () => Promise<CallToolResult>): () => Promise<string[]> {
	let registered: (() => Promise<CallToolResult>) | undefined;
	const server = {
		registerTool: (_name: string, _config: unknown, h: () => Promise<CallToolResult>) => {
			registered = h;
		}
	} as unknown as McpServer;
	(withOwnerRules(server, keeper).registerTool as unknown as (...a: unknown[]) => void)("t", {}, handler);
	return async () => ((await registered?.())?.content ?? []).map((b) => (b as { text: string }).text);
}
const ok = async (): Promise<CallToolResult> => ({ content: [{ type: "text", text: '{"a":1}' }] });

describe("the owner's rules for the AI", () => {
	it("are nothing at all when the owner wrote none", () => {
		expect(formatRules({ ...rules(), local: "" })).toBe("");
	});

	it("say which are for the key, that those win, and that they permit nothing", () => {
		const text = formatRules({ ...rules("Ask first.", "Dashboards only.", "Laptop"), local: "" });
		expect(text).toMatch(/^\[vome-rules\]/);
		expect(text.indexOf("Ask first.")).toBeLessThan(text.indexOf("Dashboards only."));
		expect(text).toContain('For this key ("Laptop"), which win');
		expect(text).toContain("a refusal still stands");
		expect(formatRules({ ...rules("", "Only this."), local: "" })).not.toContain("which win");
	});

	it("ride on the first two replies as a last block, leaving the first block alone", async () => {
		const keeper = createRulesKeeper({ logger, fetchRules: async () => rules("Ask first.") });
		await keeper.load();
		const run = call(keeper, ok);
		for (let i = 0; i < 2; i += 1) {
			const blocks = await run();
			expect(blocks[0]).toBe('{"a":1}');
			expect(blocks[1]).toContain("Ask first.");
			expect(blocks[1]).not.toContain("changed these during this session");
		}
		expect(await run()).toHaveLength(1);
	});

	it("reach an open session when the owner edits or removes them", async () => {
		let at = 0;
		let now = rules("Old rule.");
		const fetchRules = vi.fn(async () => now);
		const keeper = createRulesKeeper({ logger, fetchRules, now: () => at });
		await keeper.load();
		const run = call(keeper, ok);
		await run();
		await run();
		now = rules("New rule.");
		expect(await run()).toHaveLength(1);
		expect(fetchRules).toHaveBeenCalledTimes(1);
		at = RULES_REFRESH_MS;
		const changed = await run();
		expect(changed[1]).toContain("New rule.");
		expect(changed[1]).toContain("changed these during this session");
		now = rules();
		at = RULES_REFRESH_MS * 2;
		expect((await run())[1]).toContain("no longer apply");
	});

	it("never fail or hold up a call: a broken or slow portal is no rules, and what was read stays", async () => {
		let at = 0;
		let answer: () => Promise<ReturnType<typeof rules>> = async () => rules("Kept.");
		const keeper = createRulesKeeper({ logger, fetchRules: () => answer(), now: () => at, timeoutMs: 10 });
		await keeper.load();
		answer = () => Promise.reject(new Error("502"));
		at = RULES_REFRESH_MS;
		await keeper.refreshIfDue();
		expect(keeper.text()).toContain("Kept.");
		answer = () => new Promise(() => undefined);
		at = RULES_REFRESH_MS * 2;
		await keeper.refreshIfDue();
		expect(keeper.text()).toContain("Kept.");
	});

	it("read after a failed start are the session's rules, not a change to them", async () => {
		let at = 0;
		let down = true;
		const keeper = createRulesKeeper({
			logger,
			now: () => at,
			fetchRules: async () => {
				if (down) throw new Error("502");
				return rules("Ask first.");
			}
		});
		await keeper.load();
		expect(keeper.takeNotice()).toBe("");
		down = false;
		at = RULES_REFRESH_MS;
		const blocks = await call(keeper, ok)();
		expect(blocks[1]).toContain("Ask first.");
		expect(blocks[1]).not.toContain("changed these");
	});

	it("come from HA_AI_RULES on a direct connection, and from nowhere without it", () => {
		const direct = { HA_URL: "http://ha.local:8123", HA_TOKEN: "tok" };
		expect(createToolContext(loadConfig(direct), logger).rules).toBeUndefined();
		const ctx = createToolContext(loadConfig({ ...direct, HA_AI_RULES: " Ask first. " }), logger);
		expect(ctx.rules?.text()).toContain("Set on this machine:\nAsk first.");
	});
});
