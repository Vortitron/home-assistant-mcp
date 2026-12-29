import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { HaApiError, type HaRestClient } from "../src/ha/restClient.js";
import type { HaWsClient } from "../src/ha/wsClient.js";
import { createUnavailableEsphomeClient, type EsphomeClient } from "../src/esphome/client.js";
import { createNodeRedClient } from "../src/nodered/client.js";
import { createVomeHomeClient, type VomeHomeClient } from "../src/vomehome/client.js";
import { createInstanceManager } from "../src/vomehome/instances.js";
import { registerAllTools } from "../src/tools/index.js";
import type { ToolContext } from "../src/tools/helpers.js";

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;

interface Registered {
	config: { description?: string; annotations?: Record<string, unknown> };
	handler: Handler;
}

class FakeServer {
	readonly tools = new Map<string, Registered>();
	registerTool(name: string, config: Registered["config"], handler: Handler): void {
		this.tools.set(name, { config, handler });
	}
	async call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
		const tool = this.tools.get(name);
		if (!tool) throw new Error(`tool not registered: ${name}`);
		return tool.handler(args, {});
	}
}

const textOf = (r: CallToolResult): string => (r.content[0]?.type === "text" ? r.content[0].text : "");
const jsonOf = (r: CallToolResult): any => JSON.parse(textOf(r));
const logger = createLogger("error");

const WRITE = { HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" };

function harness(options: { env?: Record<string, string>; rest?: Partial<HaRestClient>; ws?: Partial<HaWsClient> } = {}) {
	const config = loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "tok", ...options.env });
	const rest = (options.rest ?? {}) as unknown as HaRestClient;
	const ctx: ToolContext = {
		config,
		logger,
		rest,
		ws: (options.ws ?? {}) as unknown as HaWsClient,
		esphome: createUnavailableEsphomeClient() as EsphomeClient,
		nodered: createNodeRedClient(config, logger),
		vomehome: createVomeHomeClient(config, logger) as VomeHomeClient,
		instances: createInstanceManager(config, logger, rest)
	};
	const server = new FakeServer();
	registerAllTools(server as unknown as McpServer, ctx);
	return server;
}

const NEW_TOOLS = [
	"ha_ws_command",
	"ha_list_ws_commands",
	"ha_list_scenes",
	"ha_get_scene",
	"ha_set_scene",
	"ha_delete_scene",
	"ha_activate_scene",
	"ha_list_dashboard_resources",
	"ha_set_dashboard_resource",
	"ha_delete_dashboard_resource",
	"ha_list_blueprints",
	"ha_get_blueprint",
	"ha_import_blueprint",
	"ha_delete_blueprint",
	"ha_list_zones",
	"ha_set_zone",
	"ha_delete_zone",
	"ha_set_calendar_event",
	"ha_delete_calendar_event",
	"ha_remove_device",
	"ha_set_config_entry_enabled",
	"ha_ignore_discovery",
	"ha_search_related"
];

describe("the new tools' descriptions", () => {
	const server = harness();

	it("registers every one", () => {
		for (const name of NEW_TOOLS) expect(server.tools.has(name), name).toBe(true);
	});

	it("say, for every write, which scope it needs and that the owner sets it on vome.io", () => {
		for (const name of NEW_TOOLS) {
			const { config } = server.tools.get(name)!;
			if (config.annotations?.readOnlyHint) continue;
			expect(config.description, name).toMatch(/ha:(config|write)/);
			expect(config.description, name).toMatch(/vome\.io/);
		}
	});

	it("marks the reads read-only and the generic command not", () => {
		for (const name of ["ha_list_scenes", "ha_get_scene", "ha_list_ws_commands", "ha_search_related", "ha_list_zones"]) {
			expect(server.tools.get(name)!.config.annotations?.readOnlyHint, name).toBe(true);
		}
		expect(server.tools.get("ha_ws_command")!.config.annotations?.readOnlyHint).toBe(false);
	});
});

describe("ha_ws_command", () => {
	it("sends a read with writes off, and drops a caller's id", async () => {
		const sendWsCommand = vi.fn(async () => [{ id: "z1", name: "Work" }]);
		const server = harness({ rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_ws_command", { type: "zone/list", fields: { id: 7 } }));
		expect(sendWsCommand).toHaveBeenCalledWith({ type: "zone/list" });
		expect(body).toMatchObject({ scope: "read", result: [{ id: "z1" }] });
	});

	it("refuses a write without the config flags, before sending anything", async () => {
		const sendWsCommand = vi.fn();
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: { sendWsCommand } });
		const result = await server.call("ha_ws_command", { type: "zone/create", fields: { name: "x" } });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/HA_ALLOW_CONFIG_WRITE/);
		expect(sendWsCommand).not.toHaveBeenCalled();
	});

	it("refuses credentials, the console, bare service calls and camera streams to everyone", async () => {
		const sendWsCommand = vi.fn();
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		for (const type of ["auth/long_lived_access_token", "debug_console/execute", "call_service", "camera/stream"]) {
			const result = await server.call("ha_ws_command", { type });
			expect(result.isError, type).toBe(true);
		}
		expect(sendWsCommand).not.toHaveBeenCalled();
	});

	it("passes a write through when allowed and says it was one", async () => {
		const sendWsCommand = vi.fn(async () => ({ id: "z2" }));
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_ws_command", { type: "zone/create", fields: { name: "Gym", latitude: 1, longitude: 2 } }));
		expect(sendWsCommand).toHaveBeenCalledWith({ type: "zone/create", name: "Gym", latitude: 1, longitude: 2 });
		expect(body.scope).toBe("write");
	});

	it("does not show the backup key or a webhook address, and says so", async () => {
		const reply = {
			config: {
				agents: {},
				create_backup: { agent_ids: ["hassio.local"], password: "AAAA-BBBB", name: null },
				cloudhook_url: "https://hooks.example/abc"
			}
		};
		const server = harness({ rest: { sendWsCommand: vi.fn(async () => reply) } });
		const result = await server.call("ha_ws_command", { type: "backup/config/info" });
		expect(textOf(result)).not.toMatch(/AAAA-BBBB|hooks\.example/);
		const body = jsonOf(result);
		expect(body.result.config.create_backup).toEqual({ agent_ids: ["hassio.local"], password: "[redacted]", name: null });
		expect(body.redacted).toEqual(["config.create_backup.password", "config.cloudhook_url"]);
	});

	it("refuses to save the marker where the password was", async () => {
		const sendWsCommand = vi.fn();
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		const result = await server.call("ha_ws_command", {
			type: "backup/config/update",
			fields: { create_backup: { password: "[redacted]" } }
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/hidden from an earlier reply/);
		expect(sendWsCommand).not.toHaveBeenCalled();
	});

	it("leaves a dashboard whole, as it is read to be saved back", async () => {
		const config = { views: [{ cards: [{ type: "custom:x", token: "abc" }] }] };
		const server = harness({ rest: { sendWsCommand: vi.fn(async () => config) } });
		const body = jsonOf(await server.call("ha_ws_command", { type: "lovelace/config" }));
		expect(body.result).toEqual(config);
		expect(body.redacted).toBeUndefined();
	});
});

describe("ha_list_ws_commands", () => {
	it("lists the home's own commands, marked read or write, filtered", async () => {
		const sendWsCommand = vi.fn(async () => ({
			commands: ["zone/list", "zone/create", "auth/sign_path", "camera/stream", "config/area_registry/list", "call_service", "extract_from_target"]
		}));
		const server = harness({ rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_list_ws_commands", { namespace: "zone" }));
		expect(sendWsCommand).toHaveBeenCalledWith({ type: "vomesync/ws_commands/list" });
		expect(body.source).toBe("home");
		expect(body.commands).toEqual([
			{ type: "zone/create", scope: "write" },
			{ type: "zone/list", scope: "read" }
		]);
		const all = jsonOf(await server.call("ha_list_ws_commands", {}));
		expect(all.commands).toContainEqual(expect.objectContaining({ type: "auth/sign_path", scope: "refused" }));
		expect(all.commands).toContainEqual(expect.objectContaining({ type: "camera/stream", note: expect.stringMatching(/camera tick/) }));
		expect(all.commands).toContainEqual(expect.objectContaining({ type: "call_service", scope: "refused" }));
		expect(all.commands).toContainEqual({ type: "extract_from_target", scope: "read" });
	});

	it("falls back to the curated list, and says so, when the home has no Vome command", async () => {
		const sendWsCommand = vi.fn(async () => {
			throw new HaApiError("unknown command", 501, '{"error":{"code":"unknown_command"}}');
		});
		const server = harness({ rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_list_ws_commands", { contains: "blueprint" }));
		expect(body.source).toBe("curated");
		expect(body.note).toMatch(/curated/);
		expect(body.commands.map((c: { type: string }) => c.type)).toContain("blueprint/import");
		expect(body.commands.every((c: { type: string }) => c.type.includes("blueprint"))).toBe(true);
	});
});

const SCENE_STATES = [
	{ entity_id: "scene.evening", state: "2026-12-01T18:00:00", attributes: { friendly_name: "Evening", id: "1700000000000", entity_id: ["light.hall", "light.sofa"] } },
	{ entity_id: "scene.arriving", state: "unknown", attributes: { friendly_name: "Arriving", id: "1700000000001", entity_id: ["light.hall", "lock.front"] } },
	{ entity_id: "scene.yaml_only", state: "unknown", attributes: { friendly_name: "Old", entity_id: ["light.hall"] } },
	{ entity_id: "light.hall", state: "on", attributes: { brightness: 120, friendly_name: "Hall" } },
	{ entity_id: "light.sofa", state: "off", attributes: { friendly_name: "Sofa" } },
	{ entity_id: "lock.front", state: "locked", attributes: {} }
];

function sceneRest(extra: Partial<HaRestClient> = {}): Partial<HaRestClient> {
	return {
		getStates: vi.fn(async () => SCENE_STATES),
		getState: vi.fn(async (id: string) => {
			const found = SCENE_STATES.find((s) => s.entity_id === id);
			if (!found) throw new HaApiError("not found", 404, "");
			return found;
		}),
		...extra
	};
}

describe("scenes", () => {
	it("lists scenes with their id, whether they can be edited and what they set", async () => {
		const server = harness({ rest: sceneRest() });
		const body = jsonOf(await server.call("ha_list_scenes", { include_entities: true }));
		expect(body.count).toBe(3);
		expect(body.scenes[1]).toMatchObject({ entity_id: "scene.evening", id: "1700000000000", editable: true, entity_count: 2 });
		expect(body.scenes.find((s: { entity_id: string }) => s.entity_id === "scene.yaml_only").editable).toBe(false);
	});

	it("reads a scene's config by entity id, and explains a YAML-only one", async () => {
		const getSceneConfig = vi.fn(async () => ({ name: "Evening", entities: {} }));
		const server = harness({ rest: sceneRest({ getSceneConfig }) });
		const body = jsonOf(await server.call("ha_get_scene", { scene: "scene.evening" }));
		expect(getSceneConfig).toHaveBeenCalledWith("1700000000000");
		expect(body.id).toBe("1700000000000");
		const yaml = await server.call("ha_get_scene", { scene: "scene.yaml_only" });
		expect(yaml.isError).toBe(true);
		expect(textOf(yaml)).toMatch(/YAML/);
	});

	it("captures entities' current states into a new scene", async () => {
		const upsertSceneConfig = vi.fn(async () => ({ result: "ok" }));
		const server = harness({ env: WRITE, rest: sceneRest({ upsertSceneConfig }) });
		const body = jsonOf(
			await server.call("ha_set_scene", { config: { name: "Now" }, capture_entities: ["light.hall", "light.sofa"] })
		);
		const [id, saved] = upsertSceneConfig.mock.calls[0] as unknown as [string, Record<string, any>];
		expect(id).toMatch(/^\d{13}$/);
		expect(saved.id).toBe(id);
		expect(saved.entities["light.hall"]).toEqual({ brightness: 120, friendly_name: "Hall", state: "on" });
		expect(saved.metadata["light.hall"]).toEqual({ entity_only: true });
		expect(body).toMatchObject({ saved: true, entity_count: 2 });
	});

	it("captures a device's controllable entities, leaving out sensors and diagnostics", async () => {
		const upsertSceneConfig = vi.fn(async () => ({ result: "ok" }));
		const listEntities = vi.fn(async () => [
			{ entity_id: "light.hall", device_id: "d1" },
			{ entity_id: "sensor.hall_power", device_id: "d1" },
			{ entity_id: "switch.hall_identify", device_id: "d1", entity_category: "config" },
			{ entity_id: "light.sofa", device_id: "d2" }
		]);
		const server = harness({ env: WRITE, rest: sceneRest({ upsertSceneConfig }), ws: { listEntities } });
		await server.call("ha_set_scene", { config: { name: "Hall" }, capture_devices: ["d1"] });
		const saved = (upsertSceneConfig.mock.calls[0] as unknown as [string, Record<string, any>])[1];
		expect(Object.keys(saved.entities)).toEqual(["light.hall"]);
		expect(saved.metadata).toBeUndefined();
	});

	it("refuses an unknown entity to capture, and saves nothing", async () => {
		const upsertSceneConfig = vi.fn();
		const server = harness({ env: WRITE, rest: sceneRest({ upsertSceneConfig }) });
		const result = await server.call("ha_set_scene", { config: { name: "x" }, capture_entities: ["light.nope"] });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/light\.nope/);
		expect(upsertSceneConfig).not.toHaveBeenCalled();
	});

	it("refuses a config whose id would move the scene, or a platform stanza", async () => {
		const upsertSceneConfig = vi.fn();
		const server = harness({ env: WRITE, rest: sceneRest({ upsertSceneConfig }) });
		const moved = await server.call("ha_set_scene", {
			scene_id: "1700000000000",
			config: { id: "other", name: "x", entities: { "light.hall": "on" } }
		});
		expect(textOf(moved)).toMatch(/another scene/);
		const stanza = await server.call("ha_set_scene", { config: { platform: "homeassistant", states: [] } });
		expect(stanza.isError).toBe(true);
		expect(upsertSceneConfig).not.toHaveBeenCalled();
	});

	it("refuses a scene that sets a denied domain", async () => {
		const upsertSceneConfig = vi.fn();
		const server = harness({ env: WRITE, rest: sceneRest({ upsertSceneConfig }) });
		const result = await server.call("ha_set_scene", {
			config: { name: "Arriving", entities: { "light.hall": "on", "lock.front": "unlocked" } }
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/lock\.front/);
		expect(textOf(result)).toMatch(/sensitive devices/);
		expect(upsertSceneConfig).not.toHaveBeenCalled();
	});

	it("refuses scene writes without the config flags", async () => {
		const upsertSceneConfig = vi.fn();
		const deleteSceneConfig = vi.fn();
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: sceneRest({ upsertSceneConfig, deleteSceneConfig }) });
		expect((await server.call("ha_set_scene", { config: { name: "x", entities: { "light.hall": "on" } } })).isError).toBe(true);
		expect((await server.call("ha_delete_scene", { scene: "scene.evening" })).isError).toBe(true);
		expect(upsertSceneConfig).not.toHaveBeenCalled();
		expect(deleteSceneConfig).not.toHaveBeenCalled();
	});

	it("deletes by entity id through the scene's storage id", async () => {
		const deleteSceneConfig = vi.fn(async () => ({ result: "ok" }));
		const server = harness({ env: WRITE, rest: sceneRest({ deleteSceneConfig }) });
		await server.call("ha_delete_scene", { scene: "scene.evening" });
		expect(deleteSceneConfig).toHaveBeenCalledWith("1700000000000");
	});

	it("turns a scene on, but not one that sets a denied domain", async () => {
		const callService = vi.fn(async () => []);
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: sceneRest({ callService }) });
		const ok = await server.call("ha_activate_scene", { scenes: ["scene.evening"], transition: 2 });
		expect(ok.isError).toBeFalsy();
		expect(callService).toHaveBeenCalledWith("scene", "turn_on", { transition: 2 }, { entity_id: ["scene.evening"] });
		const refused = await server.call("ha_activate_scene", { scenes: ["scene.arriving"] });
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toMatch(/lock\.front/);
		expect(callService).toHaveBeenCalledTimes(1);
	});
});

describe("dashboard resources", () => {
	it("lists, adds, changes and removes them with the commands Home Assistant uses", async () => {
		const sendWsCommand = vi.fn(async (command: Record<string, unknown>) =>
			command.type === "lovelace/resources" ? [{ id: "r1", type: "module", url: "/local/card.js" }] : { id: "r2" }
		);
		const server = harness({ env: { ...WRITE, HA_ALLOW_CODE: "true" }, rest: { sendWsCommand } });
		expect(jsonOf(await server.call("ha_list_dashboard_resources")).count).toBe(1);
		await server.call("ha_set_dashboard_resource", { url: "/local/new.js" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "lovelace/resources/create", res_type: "module", url: "/local/new.js" });
		await server.call("ha_set_dashboard_resource", { resource_id: "r1", url: "/local/card.js?v=2", type: "module" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "lovelace/resources/update", resource_id: "r1", res_type: "module", url: "/local/card.js?v=2" });
		await server.call("ha_delete_dashboard_resource", { resource_id: "r1" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "lovelace/resources/delete", resource_id: "r1" });
	});

	it("refuses something that is not a URL and writes without the flags", async () => {
		const sendWsCommand = vi.fn();
		const open = harness({ env: WRITE, rest: { sendWsCommand } });
		expect((await open.call("ha_set_dashboard_resource", { url: "javascript:alert(1)" })).isError).toBe(true);
		expect((await open.call("ha_set_dashboard_resource", { url: "//evil.example/x.js" })).isError).toBe(true);
		const closed = harness({ rest: { sendWsCommand } });
		expect((await closed.call("ha_delete_dashboard_resource", { resource_id: "r1" })).isError).toBe(true);
		expect(sendWsCommand).not.toHaveBeenCalled();
	});
});

describe("blueprints", () => {
	const LISTING = {
		"homeassistant/motion_light.yaml": {
			metadata: { name: "Motion light", domain: "automation", source_url: "https://x/m.yaml", input: { motion_entity: {}, light: { input: { light_target: {} } } } }
		},
		"broken.yaml": { error: "bad yaml" }
	};

	it("lists them with their inputs, and gets one with what uses it", async () => {
		const sendWsCommand = vi.fn(async (command: Record<string, unknown>) => {
			if (command.type === "blueprint/list") return command.domain === "automation" ? LISTING : {};
			if (command.type === "search/related") return { automation: ["automation.porch"] };
			return null;
		});
		const server = harness({ rest: { sendWsCommand } });
		const list = jsonOf(await server.call("ha_list_blueprints", {}));
		expect(list.count).toBe(2);
		expect(list.blueprints.find((b: { path: string }) => b.path === "homeassistant/motion_light.yaml").inputs).toEqual([
			"motion_entity",
			"light_target"
		]);
		const one = jsonOf(await server.call("ha_get_blueprint", { domain: "automation", path: "homeassistant/motion_light.yaml" }));
		expect(one.file).toBe("blueprints/automation/homeassistant/motion_light.yaml");
		expect(one.used_by).toEqual({ automation: ["automation.porch"] });
		expect(sendWsCommand).toHaveBeenCalledWith({ type: "search/related", item_type: "automation_blueprint", item_id: "homeassistant/motion_light.yaml" });
	});

	it("imports from a URL, saves under the suggested path and names the source", async () => {
		const sendWsCommand = vi.fn(async (command: Record<string, unknown>) =>
			command.type === "blueprint/import"
				? { suggested_filename: "someone/porch", raw_data: "blueprint: {}", blueprint: { metadata: { name: "Porch", domain: "automation", input: {} } }, validation_errors: null }
				: null
		);
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_import_blueprint", { url: "https://example.org/porch.yaml" }));
		expect(sendWsCommand).toHaveBeenLastCalledWith({
			type: "blueprint/save",
			domain: "automation",
			path: "someone/porch.yaml",
			yaml: "blueprint: {}",
			source_url: "https://example.org/porch.yaml"
		});
		expect(body).toMatchObject({ imported: true, source_url: "https://example.org/porch.yaml", path: "someone/porch.yaml" });
	});

	it("does not save a blueprint that fails validation or already exists", async () => {
		const replies: Record<string, unknown>[] = [
			{ suggested_filename: "a/b", raw_data: "x", blueprint: { metadata: { domain: "automation" } }, validation_errors: ["missing input"] },
			{ suggested_filename: "a/b", raw_data: "x", blueprint: { metadata: { domain: "automation" } }, exists: true }
		];
		const sendWsCommand = vi.fn(async () => replies.shift());
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		expect(textOf(await server.call("ha_import_blueprint", { url: "https://e.org/1" }))).toMatch(/does not validate/);
		expect(textOf(await server.call("ha_import_blueprint", { url: "https://e.org/2" }))).toMatch(/overwrite=true/);
		expect(sendWsCommand).toHaveBeenCalledTimes(2);
	});

	it("needs the config flags to import or delete", async () => {
		const sendWsCommand = vi.fn();
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: { sendWsCommand } });
		expect((await server.call("ha_import_blueprint", { url: "https://e.org/1" })).isError).toBe(true);
		expect((await server.call("ha_delete_blueprint", { domain: "automation", path: "a.yaml" })).isError).toBe(true);
		expect(sendWsCommand).not.toHaveBeenCalled();
	});
});

describe("zones", () => {
	it("lists UI zones as editable and the home zone read-only", async () => {
		const sendWsCommand = vi.fn(async () => [{ id: "work", name: "Work", latitude: 1, longitude: 2, radius: 100 }]);
		const getStates = vi.fn(async () => [
			{ entity_id: "zone.home", state: "1", attributes: { latitude: 3, longitude: 4, radius: 50, friendly_name: "Home" } },
			{ entity_id: "zone.work", state: "0", attributes: { editable: true, latitude: 1, longitude: 2 } }
		]);
		const server = harness({ rest: { sendWsCommand, getStates } });
		const body = jsonOf(await server.call("ha_list_zones"));
		expect(body.count).toBe(2);
		expect(body.zones[0]).toMatchObject({ id: "work", editable: true });
		expect(body.zones[1]).toMatchObject({ entity_id: "zone.home", editable: false });
	});

	it("creates, updates and deletes, and never touches the home zone", async () => {
		const sendWsCommand = vi.fn(async () => ({ id: "gym" }));
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		await server.call("ha_set_zone", { name: "Gym", latitude: 59.3, longitude: 18.1, radius: 80 });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "zone/create", name: "Gym", latitude: 59.3, longitude: 18.1, radius: 80 });
		await server.call("ha_set_zone", { zone_id: "gym", radius: 120 });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "zone/update", zone_id: "gym", radius: 120 });
		await server.call("ha_delete_zone", { zone_id: "gym" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "zone/delete", zone_id: "gym" });
		for (const call of [
			server.call("ha_set_zone", { zone_id: "home", radius: 10 }),
			server.call("ha_delete_zone", { zone_id: "zone.home" })
		]) {
			const result = await call;
			expect(result.isError).toBe(true);
			expect(textOf(result)).toMatch(/home zone/);
		}
		expect(sendWsCommand).toHaveBeenCalledTimes(3);
	});
});

describe("calendar events", () => {
	it("creates a plain event through the service, needing only HA_ALLOW_WRITE", async () => {
		const callService = vi.fn(async () => []);
		const sendWsCommand = vi.fn();
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: { callService, sendWsCommand } });
		const result = await server.call("ha_set_calendar_event", {
			calendar: "calendar.family",
			summary: "Dentist",
			start: "2026-12-20T10:00:00+01:00",
			end: "2026-12-20T11:00:00+01:00"
		});
		expect(result.isError).toBeFalsy();
		expect(callService).toHaveBeenCalledWith(
			"calendar",
			"create_event",
			{ summary: "Dentist", start_date_time: "2026-12-20T10:00:00+01:00", end_date_time: "2026-12-20T11:00:00+01:00" },
			{ entity_id: "calendar.family" }
		);
		const allDay = await server.call("ha_set_calendar_event", { calendar: "calendar.family", summary: "Holiday", start: "2026-12-24", end: "2026-12-25" });
		expect(allDay.isError).toBeFalsy();
		expect((callService.mock.calls[1] as unknown[])[2]).toEqual({ summary: "Holiday", start_date: "2026-12-24", end_date: "2026-12-25" });
		expect(sendWsCommand).not.toHaveBeenCalled();
	});

	it("updates and deletes over WebSocket, which needs the config flags", async () => {
		const sendWsCommand = vi.fn(async () => null);
		const limited = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: { sendWsCommand } });
		const event = { calendar: "calendar.family", uid: "u1", summary: "Dentist", start: "2026-12-20T10:00:00Z", end: "2026-12-20T11:00:00Z" };
		expect((await limited.call("ha_set_calendar_event", event)).isError).toBe(true);
		expect((await limited.call("ha_delete_calendar_event", { calendar: "calendar.family", uid: "u1" })).isError).toBe(true);
		expect(sendWsCommand).not.toHaveBeenCalled();

		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		await server.call("ha_set_calendar_event", { ...event, location: "Town" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({
			type: "calendar/event/update",
			entity_id: "calendar.family",
			uid: "u1",
			event: { summary: "Dentist", dtstart: "2026-12-20T10:00:00Z", dtend: "2026-12-20T11:00:00Z", location: "Town" }
		});
		await server.call("ha_delete_calendar_event", { calendar: "calendar.family", uid: "u1", recurrence_id: "20261220", recurrence_range: "THISANDFUTURE" });
		expect(sendWsCommand).toHaveBeenLastCalledWith({
			type: "calendar/event/delete",
			entity_id: "calendar.family",
			uid: "u1",
			recurrence_id: "20261220",
			recurrence_range: "THISANDFUTURE"
		});
	});

	it("refuses a date start with a date-time end", async () => {
		const server = harness({ env: WRITE, rest: {} });
		const result = await server.call("ha_set_calendar_event", { calendar: "calendar.family", summary: "x", start: "2026-12-24", end: "2026-12-24T10:00:00Z" });
		expect(result.isError).toBe(true);
	});
});

describe("devices, config entries, discoveries and related search", () => {
	it("removes a device from each of its entries, and explains an integration that keeps its devices", async () => {
		const listDevices = vi.fn(async () => [{ id: "d1", name: "Old plug", config_entries: ["e1", "e2"] }]);
		const sendWsCommand = vi.fn(async (command: Record<string, unknown>) => {
			if (command.config_entry_id === "e2") {
				throw new Error('WebSocket command failed: {"code":"home_assistant_error","message":"Config entry does not support device removal"}');
			}
			return null;
		});
		const server = harness({ env: WRITE, rest: { sendWsCommand }, ws: { listDevices } });
		const body = jsonOf(await server.call("ha_remove_device", { device_id: "d1" }));
		expect(body.removed_from).toEqual(["e1"]);
		expect(body.kept_by[0].reason).toMatch(/does not let you remove/);
		expect(body.gone).toBe(false);

		const onlyRefused = await server.call("ha_remove_device", { device_id: "d1", config_entry_id: "e2" });
		expect(onlyRefused.isError).toBe(true);
		expect(textOf(onlyRefused)).toMatch(/Not removed: Old plug/);
		expect((await server.call("ha_remove_device", { device_id: "nope" })).isError).toBe(true);
	});

	it("disables and enables a config entry", async () => {
		const sendWsCommand = vi.fn(async () => ({ require_restart: false }));
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		await server.call("ha_set_config_entry_enabled", { entry_id: "e1", enabled: false });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "config_entries/disable", entry_id: "e1", disabled_by: "user" });
		await server.call("ha_set_config_entry_enabled", { entry_id: "e1", enabled: true });
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "config_entries/disable", entry_id: "e1", disabled_by: null });
	});

	it("ignores a discovery under its integration's name", async () => {
		const sendWsCommand = vi.fn(async (command: Record<string, unknown>) =>
			command.type === "config_entries/flow/progress" ? [{ flow_id: "f1", handler: "shelly" }] : null
		);
		const server = harness({ env: WRITE, rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_ignore_discovery", { flow_id: "f1" }));
		expect(sendWsCommand).toHaveBeenLastCalledWith({ type: "config_entries/ignore_flow", flow_id: "f1", title: "shelly" });
		expect(body.title).toBe("shelly");
	});

	it("says what uses an entity, with writes off", async () => {
		const sendWsCommand = vi.fn(async () => ({ automation: ["automation.a", "automation.b"], scene: ["scene.evening"] }));
		const server = harness({ rest: { sendWsCommand } });
		const body = jsonOf(await server.call("ha_search_related", { item_type: "entity", item_id: "light.hall" }));
		expect(sendWsCommand).toHaveBeenCalledWith({ type: "search/related", item_type: "entity", item_id: "light.hall" });
		expect(body.total).toBe(3);
	});
});
