import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { HaRestClient } from "../src/ha/restClient.js";
import type { HaWsClient } from "../src/ha/wsClient.js";
import { createUnavailableEsphomeClient, type EsphomeClient } from "../src/esphome/client.js";
import { createNodeRedClient } from "../src/nodered/client.js";
import { createVomeHomeClient, type VomeHomeClient } from "../src/vomehome/client.js";
import { createInstanceManager } from "../src/vomehome/instances.js";
import { registerAllTools } from "../src/tools/index.js";
import type { ToolContext } from "../src/tools/helpers.js";
import { evaluateRadioWrite } from "../src/safety.js";
import {
	RADIO_KEY_READS,
	RADIO_READ_COMMANDS,
	isRadioCommand,
	radioServiceNeedsTick,
	radioWriteNeedsTick
} from "../src/tools/radioPolicy.js";

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;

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

const textOf = (r: CallToolResult) => (r.content[0] && r.content[0].type === "text" ? r.content[0].text : "");
const jsonOf = (r: CallToolResult) => JSON.parse(textOf(r));
const logger = createLogger("error");

function harness(options: { env?: Record<string, string>; ws?: Partial<HaWsClient>; rest?: Partial<HaRestClient> } = {}) {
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

const CONFIG = { HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" };
const RADIO = { ...CONFIG, HA_ALLOW_RADIO: "true" };

const ENTRIES = [
	{ entry_id: "zha-1", domain: "zha", title: "SkyConnect", state: "loaded" },
	{ entry_id: "zw-1", domain: "zwave_js", title: "Z-Wave JS", state: "loaded" },
	{ entry_id: "mt-1", domain: "matter", title: "Matter", state: "loaded" },
	{ entry_id: "th-1", domain: "thread", title: "Thread", state: "loaded" },
	{ entry_id: "otbr-1", domain: "otbr", title: "OTBR", state: "loaded" },
	{ entry_id: "hue-1", domain: "hue", title: "Hue", state: "loaded" }
];
const DEVICES = [
	{ id: "dev-coord", name: "SkyConnect", sw_version: "7.4.4", config_entries: ["zha-1"], identifiers: [["zha", "aa"]] },
	{ id: "dev-plug", name: "Hall plug", config_entries: ["zha-1"], identifiers: [["zha", "bb"]], model: "Plug", area_id: "hall" },
	{ id: "dev-door", name: "Door sensor", config_entries: ["zha-1"], identifiers: [["zha", "cc"]] },
	{ id: "dev-dimmer", name: "Dimmer", config_entries: ["zw-1"], identifiers: [["zwave_js", "4242-5"]] },
	{ id: "dev-dead", name: "Old switch", config_entries: ["zw-1"], identifiers: [["zwave_js", "4242-6"]] },
	{ id: "dev-eve", name: "Eve Energy", config_entries: ["mt-1"], identifiers: [["matter", "x"]] },
	{ id: "dev-hue", name: "Hue lamp", config_entries: ["hue-1"], identifiers: [["hue", "y"]] },
	{ id: "dev-z2m", name: "Zigbee2MQTT Bridge", manufacturer: "Zigbee2MQTT", sw_version: "2.6.0", identifiers: [["mqtt", "zigbee2mqtt_bridge_0x1"]] },
	{ id: "dev-z2m-a", name: "Kitchen sensor", via_device_id: "dev-z2m", identifiers: [["mqtt", "zigbee2mqtt_0x2"]] }
];
const ZHA = [
	{ ieee: "aa", device_type: "Coordinator", active_coordinator: true, manufacturer: "Nabu Casa", model: "SkyConnect", device_reg_id: "dev-coord", available: true },
	{ ieee: "bb", device_type: "Router", device_reg_id: "dev-plug", available: true, lqi: 200, name: "Hall plug" },
	{ ieee: "cc", device_type: "EndDevice", device_reg_id: "dev-door", available: false, lqi: 30, name: "Door sensor", last_seen: "2026-12-01T10:00:00" }
];
const ZWAVE = {
	client: { state: "connected", driver_version: "15.1.0", server_version: "3.1.0" },
	controller: {
		home_id: 4242,
		firmware_version: "7.21",
		rf_region: 1,
		status: 0,
		inclusion_state: 0,
		nodes: [
			{ node_id: 1, is_controller_node: true, status: 4, ready: true },
			{ node_id: 5, status: 4, ready: true, highest_security_class: 1, is_routing: true },
			{ node_id: 6, status: 3, ready: true, highest_security_class: -1 }
		]
	}
};

/** A home with every radio; `extra` answers or overrides single commands. */
function home(extra: Record<string, (command: Record<string, unknown>) => unknown> = {}) {
	const sent: Record<string, unknown>[] = [];
	const sendCommand = vi.fn(async (command: Record<string, unknown>) => {
		sent.push(command);
		const type = String(command.type);
		if (extra[type]) return extra[type](command);
		switch (type) {
			case "config_entries/get":
				return ENTRIES;
			case "zha/devices":
				return ZHA;
			case "zwave_js/network_status":
				return ZWAVE;
			case "zwave_js/node_status":
				return command.device_id === "dev-dead" ? { node_id: 6, status: 3 } : { node_id: 5, status: 4 };
			case "matter/network_topology":
				return { nodes: [{ node_id: 1, ha_device_id: "dev-eve", available: false, network_type: "thread", role: "end_device" }] };
			case "thread/list_datasets":
				return { datasets: [{ network_name: "ha-thread", channel: 15, pan_id: "1234", preferred: true, source: "SkyConnect" }] };
			case "repairs/list_issues":
				return { issues: [{ domain: "zha", issue_id: "inconsistent_network_settings", severity: "error" }, { domain: "hue", issue_id: "x" }] };
			default:
				return {};
		}
	});
	const ws: Partial<HaWsClient> = {
		sendCommand: sendCommand as unknown as HaWsClient["sendCommand"],
		listDevices: async () => DEVICES as never,
		listEntities: async () => [{ entity_id: "switch.hall_plug", device_id: "dev-plug" }] as never
	};
	const changes = () => sent.filter((c) => radioWriteNeedsTick(String(c.type), c) || String(c.type).startsWith("config/device_registry/remove"));
	return { ws, sent, sendCommand, changes };
}

describe("radio policy", () => {
	it("knows reads from changes, and a network key is not a read", () => {
		for (const type of RADIO_READ_COMMANDS) expect(radioWriteNeedsTick(type), type).toBe(false);
		for (const type of RADIO_KEY_READS) expect(radioWriteNeedsTick(type), type).toBe(true);
		for (const type of ["zha/devices/permit", "zwave_js/add_node", "zwave_js/hard_reset_controller", "matter/commission", "otbr/create_network", "zwave_js/new_in_2027"]) {
			expect(radioWriteNeedsTick(type), type).toBe(true);
		}
		expect(radioWriteNeedsTick("matter/interview_node")).toBe(false);
		expect(radioWriteNeedsTick("config/entity_registry/update")).toBe(false);
		expect(isRadioCommand("lovelace/config")).toBe(false);
	});

	it("lets a pairing be stopped without the tick, but not opened with an install code", () => {
		expect(radioWriteNeedsTick("zha/devices/permit", { duration: 0 })).toBe(false);
		expect(radioWriteNeedsTick("zha/devices/permit", { duration: 60 })).toBe(true);
		expect(radioWriteNeedsTick("zha/devices/permit", { duration: 0, source_ieee: "x", install_code: "y" })).toBe(true);
	});

	it("names the services that change a network", () => {
		expect(radioServiceNeedsTick("zha", "permit")).toBe(true);
		expect(radioServiceNeedsTick("zwave_js", "set_config_parameter")).toBe(true);
		expect(radioServiceNeedsTick("zwave_js", "ping")).toBe(false);
		expect(radioServiceNeedsTick("light", "turn_on")).toBe(false);
	});

	it("is off by default in direct mode and deferred to the key through Vome", () => {
		expect(loadConfig({ HA_URL: "http://h", HA_TOKEN: "t" }).safety.allowRadio).toBe(false);
		const brokered = { VOMEHOME_TOKEN: "vh", VOMEHOME_INSTANCE_ID: "srv-1" };
		expect(loadConfig(brokered).safety.allowRadio).toBe(true);
		expect(loadConfig({ ...brokered, HA_ALLOW_RADIO: "false" }).safety.allowRadio).toBe(false);
		// A policy built without the field refuses.
		expect(evaluateRadioWrite({ allowWrite: true, allowConfigWrite: true, denyDomains: [], allowDomains: [] }).allowed).toBe(false);
	});
});

describe("ha_radio_status", () => {
	it("reads every radio with no write flags at all, compactly", async () => {
		const h = home();
		const body = jsonOf(await harness({ ws: h.ws }).call("ha_radio_status"));
		expect(body.zigbee).toMatchObject({ devices: 2, offline: 1, weak_signal: 0, coordinator: { model: "SkyConnect", firmware: "7.4.4" } });
		expect(body.zigbee.offline_devices.items[0]).toMatchObject({ device_id: "dev-door", name: "Door sensor" });
		expect(body.zwave[0]).toMatchObject({ entry_id: "zw-1", nodes: 2, dead: 1, controller: { firmware: "7.21", inclusion: "idle", status: "ready" } });
		expect(body.zwave[0].dead_nodes.items[0]).toMatchObject({ device_id: "dev-dead", node_id: 6 });
		expect(body.matter).toMatchObject({ nodes: 1, offline: 1, by_network: { thread: 1 } });
		expect(body.thread.preferred_network).toBe("ha-thread");
		expect(body.thread.border_routers).toHaveLength(1);
		expect(body.zigbee2mqtt).toMatchObject({ devices: 1 });
		expect(body.repairs).toEqual([{ domain: "zha", issue_id: "inconsistent_network_settings", severity: "error" }]);
		expect(h.changes()).toEqual([]);
		// Never asks for a key: no TLV, no ZHA network settings, no otbr/info.
		expect(h.sent.map((c) => c.type)).not.toEqual(expect.arrayContaining(["thread/get_dataset_tlv"]));
		for (const c of h.sent) expect(RADIO_KEY_READS.has(String(c.type))).toBe(false);
	});

	it("says when there is nothing, and keeps going when one radio fails", async () => {
		const empty = home({ "config_entries/get": () => [] });
		const body = jsonOf(await harness({ ws: { ...empty.ws, listDevices: async () => [] } }).call("ha_radio_status"));
		expect(body.none_found).toMatch(/no Zigbee/);

		const broken = home({
			"zha/devices": () => {
				throw new Error("boom");
			}
		});
		const partial = jsonOf(await harness({ ws: broken.ws }).call("ha_radio_status"));
		expect(partial.zigbee).toEqual({ error: "boom" });
		expect(partial.zwave[0].nodes).toBe(2);
	});
});

describe("ha_radio_devices", () => {
	it("lists one radio's devices and can keep only the problems", async () => {
		const h = home();
		const server = harness({ ws: h.ws });
		const zigbee = jsonOf(await server.call("ha_radio_devices", { radio: "zigbee" }));
		expect(zigbee.total).toBe(3);
		const problems = jsonOf(await server.call("ha_radio_devices", { radio: "zwave", problems_only: true }));
		expect(problems.items).toEqual([expect.objectContaining({ device_id: "dev-dead", status: "dead" })]);
	});
});

describe("ha_radio_pair", () => {
	it("is refused without HA_ALLOW_RADIO, even with config writes, and sends nothing", async () => {
		const h = home();
		const result = await harness({ env: CONFIG, ws: h.ws }).call("ha_radio_pair", { radio: "zigbee" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/HA_ALLOW_RADIO/);
		expect(h.sent).toEqual([]);
	});

	it("opens the Zigbee network for a short default time", async () => {
		const h = home();
		const body = jsonOf(await harness({ env: RADIO, ws: h.ws }).call("ha_radio_pair", { radio: "zigbee" }));
		expect(body.open_for_seconds).toBe(60);
		expect(h.sent).toContainEqual({ type: "zha/devices/permit", duration: 60 });
	});

	it("stops a pairing with config writes alone", async () => {
		const h = home();
		const result = await harness({ env: CONFIG, ws: h.ws }).call("ha_radio_pair", { radio: "zigbee", action: "stop" });
		expect(result.isError).toBeFalsy();
		expect(h.sent).toContainEqual({ type: "zha/devices/permit", duration: 0 });
	});

	it("provisions a SmartStart QR code and includes an S2 one with it", async () => {
		const smart = home({ "zwave_js/parse_qr_code_string": () => ({ version: 1, dsk: "1-2" }) });
		await harness({ env: RADIO, ws: smart.ws }).call("ha_radio_pair", { radio: "zwave", code: "9001..." });
		expect(smart.sent).toContainEqual({ type: "zwave_js/provision_smart_start_node", entry_id: "zw-1", qr_provisioning_information: { version: 1, dsk: "1-2" } });

		const s2 = home({ "zwave_js/parse_qr_code_string": () => ({ version: 0, dsk: "1-2" }) });
		await harness({ env: RADIO, ws: s2.ws }).call("ha_radio_pair", { radio: "zwave", code: "9001..." });
		expect(s2.sent).toContainEqual({ type: "zwave_js/add_node", entry_id: "zw-1", inclusion_strategy: 4, qr_provisioning_information: { version: 0, dsk: "1-2" } });
	});

	it("answers an S2 prompt with granted classes and the PIN", async () => {
		const h = home();
		const server = harness({ env: RADIO, ws: h.ws });
		await server.call("ha_radio_pair", { radio: "zwave", action: "grant", security_classes: ["S2_Authenticated", "S2_Unauthenticated"] });
		await server.call("ha_radio_pair", { radio: "zwave", action: "enter_pin", pin: "12345" });
		expect(h.sent).toContainEqual({ type: "zwave_js/grant_security_classes", entry_id: "zw-1", security_classes: [1, 0], client_side_auth: false });
		expect(h.sent).toContainEqual({ type: "zwave_js/validate_dsk_and_enter_pin", entry_id: "zw-1", pin: "12345" });
	});

	it("tells the agent which tick the owner must change when Vome refuses", async () => {
		const h = home({
			"matter/commission": () => {
				throw new Error("VomeHome broker POST /ws/command responded 403: ... needs this key's tick (ha:radio) ...");
			}
		});
		const result = await harness({ env: RADIO, ws: h.ws }).call("ha_radio_pair", { radio: "matter", code: "MT:Y.K9042C00KA0648G00" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/vome\.io.*Change Zigbee, Z-Wave, Matter and Thread networks/);
	});

	it("says a Matter commission that outlasts the wait may still finish", async () => {
		const h = home({
			"matter/commission": () => {
				throw new Error("WebSocket command 'matter/commission' timed out");
			}
		});
		const body = jsonOf(await harness({ env: RADIO, ws: h.ws }).call("ha_radio_pair", { radio: "matter", code: "MT:Y" }));
		expect(body.commissioned).toBe("unknown");
	});
});

describe("ha_radio_remove", () => {
	it("only describes the removal without confirm, even with every flag on", async () => {
		const h = home();
		const callService = vi.fn();
		const body = jsonOf(await harness({ env: RADIO, ws: h.ws, rest: { callService } }).call("ha_radio_remove", { device_id: "dev-plug" }));
		expect(body.removed).toBe(false);
		expect(body.would_remove).toMatchObject({ name: "Hall plug", radio: "zigbee", entities: 1, area_id: "hall" });
		expect(callService).not.toHaveBeenCalled();
		expect(h.changes()).toEqual([]);
	});

	it("is refused with confirm but without HA_ALLOW_RADIO", async () => {
		const h = home();
		const callService = vi.fn();
		const result = await harness({ env: CONFIG, ws: h.ws, rest: { callService } }).call("ha_radio_remove", { device_id: "dev-plug", confirm: true });
		expect(result.isError).toBe(true);
		expect(callService).not.toHaveBeenCalled();
	});

	it("removes a Zigbee device by its IEEE, and never the coordinator", async () => {
		const h = home();
		const callService = vi.fn(async () => []);
		const server = harness({ env: RADIO, ws: h.ws, rest: { callService } });
		const body = jsonOf(await server.call("ha_radio_remove", { device_id: "dev-plug", confirm: true }));
		expect(body.removed).toBe(true);
		expect(callService).toHaveBeenCalledWith("zha", "remove", { ieee: "bb" });
		const coordinator = await server.call("ha_radio_remove", { device_id: "dev-coord", confirm: true });
		expect(coordinator.isError).toBe(true);
		expect(callService).toHaveBeenCalledTimes(1);
	});

	it("removes a dead Z-Wave node outright and excludes a working one", async () => {
		const dead = home();
		await harness({ env: RADIO, ws: dead.ws }).call("ha_radio_remove", { device_id: "dev-dead", confirm: true });
		expect(dead.sent).toContainEqual({ type: "zwave_js/remove_failed_node", device_id: "dev-dead" });

		const alive = home();
		const body = jsonOf(await harness({ env: RADIO, ws: alive.ws }).call("ha_radio_remove", { device_id: "dev-dimmer", confirm: true }));
		expect(alive.sent).toContainEqual({ type: "zwave_js/remove_node", entry_id: "zw-1" });
		expect(body.removed).toBe("waiting");
	});

	it("takes a Matter node off the fabric through the device registry", async () => {
		const h = home();
		await harness({ env: RADIO, ws: h.ws }).call("ha_radio_remove", { device_id: "dev-eve", confirm: true });
		expect(h.sent).toContainEqual({ type: "config/device_registry/remove_config_entry", device_id: "dev-eve", config_entry_id: "mt-1" });
	});

	it("refuses a device on no radio", async () => {
		const h = home();
		const result = await harness({ env: RADIO, ws: h.ws }).call("ha_radio_remove", { device_id: "dev-hue", confirm: true });
		expect(result.isError).toBe(true);
	});
});

describe("ha_zwave_config_parameters", () => {
	const PARAMS = {
		"5-112-0-3": { property: 3, endpoint: 0, value: 10, metadata: { label: "LED brightness", min: 0, max: 99, writeable: true } },
		"5-112-0-1": { property: 1, endpoint: 0, value: 0, metadata: { label: "Mode", states: { 0: "Normal", 1: "Inverted" }, writeable: true } },
		"5-112-0-9": { property: 9, endpoint: 0, value: 4, metadata: { label: "Firmware flag", writeable: false } }
	};

	it("lists the cache with read access only", async () => {
		const h = home({ "zwave_js/get_config_parameters": () => PARAMS });
		const body = jsonOf(await harness({ ws: h.ws }).call("ha_zwave_config_parameters", { device_id: "dev-dimmer" }));
		expect(body.parameters.map((p: { property: number }) => p.property)).toEqual([1, 3, 9]);
		expect(body.source).toBe("cache");
	});

	it("needs HA_ALLOW_RADIO to set, and checks the value against the cached range first", async () => {
		const h = home({ "zwave_js/get_config_parameters": () => PARAMS, "zwave_js/set_config_parameter": () => ({ status: "queued" }) });
		const refused = await harness({ env: CONFIG, ws: h.ws }).call("ha_zwave_config_parameters", { device_id: "dev-dimmer", action: "set", property: 3, value: 50 });
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toMatch(/HA_ALLOW_RADIO/);

		const server = harness({ env: RADIO, ws: h.ws });
		expect((await server.call("ha_zwave_config_parameters", { device_id: "dev-dimmer", action: "set", property: 3, value: 150 })).isError).toBe(true);
		expect((await server.call("ha_zwave_config_parameters", { device_id: "dev-dimmer", action: "set", property: 1, value: 7 })).isError).toBe(true);
		expect((await server.call("ha_zwave_config_parameters", { device_id: "dev-dimmer", action: "set", property: 9, value: 1 })).isError).toBe(true);
		expect(h.sent.filter((c) => c.type === "zwave_js/set_config_parameter")).toEqual([]);

		const ok = jsonOf(await server.call("ha_zwave_config_parameters", { device_id: "dev-dimmer", action: "set", property: 3, value: 50 }));
		expect(ok).toMatchObject({ previous: 10, status: "queued" });
		expect(h.sent).toContainEqual({ type: "zwave_js/set_config_parameter", device_id: "dev-dimmer", property: 3, endpoint: 0, value: 50 });
	});
});

describe("ha_call_service and radio services", () => {
	it("refuses zha.permit without HA_ALLOW_RADIO, and still allows ordinary services", async () => {
		const callService = vi.fn(async () => []);
		const server = harness({ env: { HA_ALLOW_WRITE: "true" }, rest: { callService } });
		const refused = await server.call("ha_call_service", { domain: "zha", service: "permit", data: { duration: 60 } });
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toMatch(/HA_ALLOW_RADIO/);
		expect(callService).not.toHaveBeenCalled();
		await server.call("ha_call_service", { domain: "zwave_js", service: "ping", target: { entity_id: "sensor.x" }, return_response: false });
		expect(callService).toHaveBeenCalledTimes(1);

		const allowed = harness({ env: { HA_ALLOW_WRITE: "true", HA_ALLOW_RADIO: "true" }, rest: { callService } });
		await allowed.call("ha_call_service", { domain: "zha", service: "permit", data: { duration: 60 }, return_response: false });
		expect(callService).toHaveBeenCalledTimes(2);
	});
});
