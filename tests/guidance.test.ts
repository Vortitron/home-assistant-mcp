import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { HaRestClient } from "../src/ha/restClient.js";
import type { HaWsClient } from "../src/ha/wsClient.js";
import { createUnavailableEsphomeClient, type EsphomeClient } from "../src/esphome/client.js";
import { createNodeRedClient } from "../src/nodered/client.js";
import { createVomeHomeClient } from "../src/vomehome/client.js";
import { createInstanceManager } from "../src/vomehome/instances.js";
import { registerAllTools } from "../src/tools/index.js";
import type { ToolContext } from "../src/tools/helpers.js";
import { GUIDANCE_INSTRUCTIONS, PROMPT_NAMES, registerGuidance, serverInstructions } from "../src/guidance/register.js";
import { HA_SKILLS_COMMIT, listGuides, lookupGuide, sectionOf } from "../src/guidance/guides.js";
// @ts-expect-error -- a plain .mjs script without types
import { applyToolConditions, drift, PLUGIN_SKILLS, registeredTools } from "../scripts/build-guidance.mjs";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const logger = createLogger("error");

function context(rest: Partial<HaRestClient> = {}, env: Record<string, string> = {}): ToolContext {
	const config = loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "tok", ...env });
	const mockRest = rest as unknown as HaRestClient;
	return {
		config,
		logger,
		rest: mockRest,
		ws: {} as unknown as HaWsClient,
		esphome: createUnavailableEsphomeClient() as EsphomeClient,
		nodered: createNodeRedClient(config, logger),
		vomehome: createVomeHomeClient(config, logger),
		instances: createInstanceManager(config, logger, mockRest)
	};
}

async function connect(rest: Partial<HaRestClient> = {}, env: Record<string, string> = {}): Promise<Client> {
	const server = new McpServer({ name: "test", version: "0" }, { instructions: serverInstructions() });
	registerAllTools(server, context(rest, env));
	registerGuidance(server);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: "test-client", version: "0" });
	await client.connect(clientSide);
	return client;
}

function textOf(result: unknown): string {
	const first = (result as CallToolResult).content[0];
	return first && first.type === "text" ? first.text : "";
}

describe("vendored guidance", () => {
	it("keeps homeassistant-ai/skills' licence, its pinned commit and a NOTICE crediting it", () => {
		const source = JSON.parse(read("guidance/homeassistant-ai/SOURCE.json"));
		expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(source.commit).toBe(HA_SKILLS_COMMIT);
		expect(read("guidance/homeassistant-ai/LICENSE")).toContain("MIT License");
		const notice = read("NOTICE");
		expect(notice).toContain("homeassistant-ai/skills");
		expect(notice).toContain("homeassistant-ai/ha-mcp");
		expect(notice).toContain("best_practice_checker.py");
		expect(read("src/guidance/bestPractice.ts")).toContain("homeassistant-ai/ha-mcp");
	});

	it("serves the vendored text unchanged after our preface", () => {
		const original = read("guidance/homeassistant-ai/skills/home-assistant-best-practices/SKILL.md");
		const served = listGuides().find((g) => g.name === "home-assistant-best-practices")?.files["SKILL.md"] ?? "";
		const body = original.slice(original.indexOf("\n---\n") + 5);
		expect(served.startsWith("---\nname: home-assistant-best-practices\n")).toBe(true);
		expect(served).toContain("how this guide works through Vome");
		expect(served).toContain(HA_SKILLS_COMMIT.slice(0, 12));
		expect(served.endsWith(body)).toBe(true);
	});
});

describe("generated guidance", () => {
	it("matches guidance/: run `npm run guidance` after changing it", () => {
		expect(drift()).toEqual([]);
	});

	it("gives the plugin the same files the server serves", () => {
		for (const guide of listGuides()) {
			for (const [path, text] of Object.entries(guide.files)) {
				expect(read(`${PLUGIN_SKILLS}/${guide.name}/${path}`)).toBe(text);
			}
		}
	});

	it("lists the plugin in the marketplace", () => {
		const market = JSON.parse(read(".claude-plugin/marketplace.json"));
		const entry = market.plugins.find((p: { name: string }) => p.name === "vome-skills");
		expect(entry?.source).toBe("./claude-plugin/vome-skills");
		const manifest = JSON.parse(read("claude-plugin/vome-skills/.claude-plugin/plugin.json"));
		expect(manifest.name).toBe("vome-skills");
		expect(existsSync(new URL("claude-plugin/vome-skills/README.md", root))).toBe(true);
	});

	it("picks text by which tools this server has", () => {
		const text = "a\n<!-- if-tool ha_get_guide -->\nyes\n<!-- else -->\nno\n<!-- end-if -->\nb\n<!-- if-tool nope -->\nhidden\n<!-- end-if -->\n";
		expect(applyToolConditions(text, new Set(["ha_get_guide"]))).toBe("a\nyes\nb\n");
		expect(applyToolConditions(text, new Set())).toBe("a\nno\nb\n");
		expect(() => applyToolConditions("<!-- if-tool x -->\nopen\n", new Set())).toThrow();
	});

	it("describes undo by whether this server has the tool", () => {
		const safe = listGuides().find((g) => g.name === "vome-safe-changes")?.files["SKILL.md"] ?? "";
		expect(safe).not.toContain("<!--");
		if (registeredTools().has("vome_undo_change")) expect(safe).toContain("puts one back");
		else expect(safe).toContain("Until this server has those tools");
	});
});

describe("guide lookup", () => {
	it("cuts a file to one section by its anchor, skipping headings in code", () => {
		const md = "# A\n\n## One\ntext\n```yaml\n# not a heading\n```\n### Deeper\nmore\n## Two\nother\n";
		expect(sectionOf(md, "one")).toBe("## One\ntext\n```yaml\n# not a heading\n```\n### Deeper\nmore");
		expect(sectionOf(md, "not-a-heading")).toBeUndefined();
	});

	it("takes the guide name in the file, a skill:// prefix, or finds the guide from the file", () => {
		expect(lookupGuide(undefined, "home-assistant-best-practices/references/scenes.md")).toMatchObject({ ok: true });
		expect(lookupGuide(undefined, "skill://vome-access/SKILL.md")).toMatchObject({ ok: true });
		expect(lookupGuide(undefined, "references/scenes.md")).toMatchObject({ ok: true });
		expect(lookupGuide("vome-esphome")).toMatchObject({ ok: true, path: "SKILL.md" });
	});

	it("says what exists when asked for something that does not", () => {
		const noGuide = lookupGuide("nope");
		expect(noGuide.ok).toBe(false);
		expect(noGuide.ok ? "" : noGuide.message).toContain("vome-access");
		const noSection = lookupGuide(undefined, "home-assistant-best-practices/references/scenes.md#nope");
		expect(noSection.ok ? "" : noSection.message).toContain("#");
		const clash = lookupGuide("vome-access", "home-assistant-best-practices/SKILL.md");
		expect(clash.ok).toBe(false);
	});
});

describe("guidance over MCP", () => {
	it("tells every session about the guides, after the no-home advice when there is no home", async () => {
		const client = await connect();
		expect(client.getInstructions()).toBe(GUIDANCE_INSTRUCTIONS);
		expect(serverInstructions({ noHomeYet: "No home." })).toBe(`No home.\n\n${GUIDANCE_INSTRUCTIONS}`);
		// The owner's rules come before the guides: clients cut the end off.
		expect(serverInstructions({ noHomeYet: "No home.", ownerRules: "Rules." })).toBe(
			`No home.\n\nRules.\n\n${GUIDANCE_INSTRUCTIONS}`
		);
		await client.close();
	});

	it("lists every guide file as a skill:// resource, plus a manifest per guide", async () => {
		const client = await connect();
		const { resources } = await client.listResources();
		const uris = resources.map((r) => r.uri);
		for (const guide of listGuides()) {
			for (const path of Object.keys(guide.files)) expect(uris).toContain(`skill://${guide.name}/${path}`);
			expect(uris).toContain(`skill://${guide.name}/_manifest`);
		}
		const skill = resources.find((r) => r.uri === "skill://vome-access/SKILL.md");
		expect(skill?.mimeType).toBe("text/markdown");
		await client.close();
	});

	it("reads a guide file and a manifest", async () => {
		const client = await connect();
		const file = await client.readResource({ uri: "skill://home-assistant-best-practices/references/triggers-and-conditions.md" });
		const content = file.contents[0] as { text: string };
		expect(content.text).toContain("Native Conditions");
		const manifest = await client.readResource({ uri: "skill://vome-access/_manifest" });
		expect(JSON.parse((manifest.contents[0] as { text: string }).text)).toMatchObject({ skill: "vome-access", source: "vome" });
		await client.close();
	});

	it("offers the workflows as prompts with their guides embedded", async () => {
		const client = await connect();
		const { prompts } = await client.listPrompts();
		expect(prompts.map((p) => p.name).sort()).toEqual([...PROMPT_NAMES].sort());
		const got = await client.getPrompt({ name: "build-automation", arguments: { request: "hall light on motion after dark" } });
		const [ask, ...embedded] = got.messages;
		expect(ask?.content).toMatchObject({ type: "text" });
		expect((ask?.content as { text: string }).text).toContain("hall light on motion after dark");
		expect(embedded.map((m) => (m.content as { resource: { uri: string } }).resource.uri)).toEqual([
			"skill://vome-safe-changes/SKILL.md",
			"skill://home-assistant-best-practices/SKILL.md"
		]);
		const refused = await client.getPrompt({ name: "vome-refused", arguments: {} });
		expect((refused.messages[1]?.content as { resource: { text: string } }).resource.text).toContain("Also allow sensitive devices");
		await client.close();
	});
});

describe("ha_get_guide", () => {
	it("lists the guides with no arguments, and reads one, a file and a section", async () => {
		const client = await connect();
		const index = textOf(await client.callTool({ name: "ha_get_guide", arguments: {} }));
		for (const guide of listGuides()) expect(index).toContain(`## ${guide.name}`);

		const whole = textOf(await client.callTool({ name: "ha_get_guide", arguments: { name: "home-assistant-best-practices" } }));
		expect(whole).toContain("Decision Workflow");
		expect(whole).toContain('file="<file>"): references/');

		const section = textOf(
			await client.callTool({
				name: "ha_get_guide",
				arguments: { file: "home-assistant-best-practices/references/automation-actions.md#automation-modes" }
			})
		);
		expect(section.startsWith("## Automation Modes")).toBe(true);
		expect(section).not.toContain("## Continue on Error");
		await client.close();
	});

	it("refuses an unknown guide with the ones there are", async () => {
		const client = await connect();
		const result = (await client.callTool({ name: "ha_get_guide", arguments: { name: "nope" } })) as CallToolResult;
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("vome-safe-changes");
		await client.close();
	});

	it("reads no home: no Home Assistant call, no instance stamp", async () => {
		const getStates = vi.fn(async () => {
			throw new Error("should not be called");
		});
		const getConfig = vi.fn(async () => {
			throw new Error("should not be called");
		});
		const client = await connect({ getStates, getConfig } as Partial<HaRestClient>);
		const result = (await client.callTool({ name: "ha_get_guide", arguments: { name: "vome-access" } })) as CallToolResult;
		expect(result.isError).toBeFalsy();
		expect(result.content).toHaveLength(1);
		expect(getStates).not.toHaveBeenCalled();
		expect(getConfig).not.toHaveBeenCalled();
		await client.close();
	});
});

describe("best-practice warnings on saves", () => {
	const WRITE = { HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" };
	const states = [{ entity_id: "light.a", state: "on", attributes: {} }];
	const bad = {
		alias: "x",
		triggers: [{ trigger: "template", value_template: "{{ states('sensor.t') | float > 25 }}" }],
		actions: [{ action: "light.turn_on", target: { entity_id: "light.gone" } }],
		mode: "single"
	};

	function body(result: unknown): any {
		return JSON.parse(textOf(result));
	}

	it("saves the automation and says what it found, unknown entities included", async () => {
		const upsertAutomationConfig = vi.fn(async () => ({ result: "ok" }));
		const getStates = vi.fn(async () => states);
		const client = await connect({ upsertAutomationConfig, getStates } as Partial<HaRestClient>, WRITE);
		const reply = body(await client.callTool({ name: "ha_set_automation", arguments: { automation_id: "x", config: bad } }));
		expect(upsertAutomationConfig).toHaveBeenCalledTimes(1);
		expect(reply.saved).toBe(true);
		const rules = reply.best_practice.warnings.map((w: { rule: string }) => w.rule);
		expect(rules).toContain("template-numeric-comparison");
		expect(rules).toContain("unknown-entity");
		expect(reply.best_practice.note).toContain("Saved anyway");
		await client.close();
	});

	it("adds nothing to a clean save", async () => {
		const upsertAutomationConfig = vi.fn(async () => ({ result: "ok" }));
		const getStates = vi.fn(async () => states);
		const client = await connect({ upsertAutomationConfig, getStates } as Partial<HaRestClient>, WRITE);
		const clean = { alias: "x", triggers: [{ trigger: "state", entity_id: "light.a" }], actions: [{ action: "light.turn_off", target: { entity_id: "light.a" } }], mode: "single" };
		const reply = body(await client.callTool({ name: "ha_set_automation", arguments: { automation_id: "x", config: clean } }));
		expect(reply.best_practice).toBeUndefined();
		await client.close();
	});

	it("still saves, without the entity check, when the states cannot be read", async () => {
		const upsertAutomationConfig = vi.fn(async () => ({ result: "ok" }));
		const getStates = vi.fn(async () => {
			throw new Error("down");
		});
		const client = await connect({ upsertAutomationConfig, getStates } as Partial<HaRestClient>, WRITE);
		const reply = body(await client.callTool({ name: "ha_set_automation", arguments: { automation_id: "x", config: bad } }));
		expect(reply.saved).toBe(true);
		const rules = reply.best_practice.warnings.map((w: { rule: string }) => w.rule);
		expect(rules).not.toContain("unknown-entity");
		await client.close();
	});

	it("check_only saves nothing and needs no write access", async () => {
		const upsertAutomationConfig = vi.fn(async () => ({}));
		const upsertScriptConfig = vi.fn(async () => ({}));
		const getStates = vi.fn(async () => states);
		const client = await connect({ upsertAutomationConfig, upsertScriptConfig, getStates } as Partial<HaRestClient>);
		const automation = body(await client.callTool({ name: "ha_set_automation", arguments: { automation_id: "x", config: bad, check_only: true } }));
		expect(automation.saved).toBe(false);
		expect(automation.best_practice.note).toContain("Not saved");
		const script = body(
			await client.callTool({ name: "ha_set_script", arguments: { script_id: "y", config: { sequence: [{ service: "light.turn_on" }] }, check_only: true } })
		);
		expect(script.best_practice.warnings.map((w: { rule: string }) => w.rule)).toContain("legacy-service-key");
		const clean = body(await client.callTool({ name: "ha_set_script", arguments: { script_id: "y", config: { sequence: [] }, check_only: true } }));
		expect(clean.best_practice.warnings).toEqual([]);
		expect(upsertAutomationConfig).not.toHaveBeenCalled();
		expect(upsertScriptConfig).not.toHaveBeenCalled();
		await client.close();
	});

	it("warns on a script save and a dashboard save", async () => {
		const upsertScriptConfig = vi.fn(async () => ({ result: "ok" }));
		const getStates = vi.fn(async () => states);
		const sendWsCommand = vi.fn(async () => null);
		const ctx = context({ upsertScriptConfig, getStates, sendWsCommand } as Partial<HaRestClient>, WRITE);
		const server = new McpServer({ name: "test", version: "0" });
		registerAllTools(server, ctx);
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await server.connect(serverSide);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(clientSide);

		const script = body(
			await client.callTool({ name: "ha_set_script", arguments: { script_id: "raise_heat", config: { sequence: [{ delay: 300000 }] } } })
		);
		expect(upsertScriptConfig).toHaveBeenCalledTimes(1);
		expect(script.best_practice.warnings.map((w: { rule: string }) => w.rule)).toContain("duration-bare-number");

		const dashboard = body(
			await client.callTool({
				name: "ha_save_dashboard",
				arguments: { url_path: "test-dash", config: { views: [{ cards: [{ type: "tile", entity: "light.gone" }] }] } }
			})
		);
		expect(sendWsCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "lovelace/config/save" }));
		expect(dashboard.saved).toBe(true);
		expect(dashboard.best_practice.warnings.map((w: { rule: string }) => w.rule)).toEqual(["dashboard-unknown-entity"]);
		await client.close();
	});
});
