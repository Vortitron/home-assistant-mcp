import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { evaluateWsCommand, inferWsScope } from "../src/ha/wsPolicy.js";

/**
 * The portal's classification table (tests/test_ha_broker.py in
 * Vortitron/VomeHome: test_unknown_websocket_verbs_need_config_scope and its
 * neighbours). This port must answer the same; change both together.
 */
const READS = [
	"config/area_registry/list",
	"config/device_registry/list",
	"config/entity_registry/list",
	"config/entity_registry/get",
	"config/floor_registry/list",
	"config/label_registry/list",
	"history/history_during_period",
	"recorder/statistics_during_period",
	"recorder/list_statistic_ids",
	"recorder/info",
	"logbook/get_events",
	"energy/get_prefs",
	"person/list",
	"zone/list",
	"search/related",
	"repairs/list_issues",
	"frontend/get_themes",
	"system_log/list",
	"trace/list",
	"trace/get",
	"backup/info",
	"backup/details",
	"assist_pipeline/pipeline/list",
	"matter/node_diagnostics",
	"hacs/repository/releases",
	"config_entries/flow/progress",
	"extract_from_target",
	"automation/config",
	"script/config",
	"homeassistant/expose_entity/list",
	"homeassistant/expose_new_entities/get",
	"config/auth/list",
	"lovelace/resources",
	"lovelace/dashboards/list",
	"blueprint/list",
	"blueprint/substitute",
	"vomesync/ws_commands/list",
	"config_entries/get",
	"marketplace/repositories/list"
];

const WRITES = [
	"backup/generate",
	"backup/restore",
	"zha/devices/permit",
	"zwave_js/hard_reset_controller",
	"thread/add_dataset_tlv",
	"cloud/logout",
	"system_log/clear",
	"zha/devices",
	"matter/interview_node",
	"matter/commission",
	"matter/remove_matter_fabric",
	"homeassistant/expose_entity",
	"homeassistant/expose_new_entities/set",
	"config/entity_registry/update",
	"config/entity_registry/remove",
	"config/auth/create",
	"config/auth_provider/homeassistant/admin_change_password",
	"hacs/repository/download",
	"marketplace/repository/install",
	"assist_pipeline/run",
	"assist_pipeline/pipeline/update",
	"lovelace/config/save",
	"lovelace/resources/create",
	"lovelace/resources/update",
	"lovelace/resources/delete",
	"blueprint/import",
	"blueprint/save",
	"blueprint/delete",
	"zone/create",
	"zone/update",
	"zone/delete",
	"config/device_registry/remove_config_entry",
	"calendar/event/create",
	"calendar/event/update",
	"calendar/event/delete",
	"config_entries/disable",
	"config_entries/ignore_flow",
	"camera/stream",
	"auth/long_lived_access_token"
];

const OPEN = loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "t", HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" }).safety;
const READ_ONLY = loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "t" }).safety;
const NO_DENY = { ...OPEN, denyDomains: [] };

describe("WebSocket command classification (mirrors the portal)", () => {
	it.each(READS)("%s is a read", (type) => {
		expect(inferWsScope(type)).toBe("read");
	});

	it.each(WRITES)("%s is a write", (type) => {
		expect(inferWsScope(type)).toBe("write");
	});

	it("lets supervisor/api's method decide", () => {
		expect(inferWsScope("supervisor/api", { method: "get" })).toBe("read");
		expect(inferWsScope("supervisor/api", {})).toBe("read");
		expect(inferWsScope("supervisor/api", { method: "post" })).toBe("write");
	});
});

describe("the local gate for ha_ws_command", () => {
	it("lets a read through with writes off", () => {
		expect(evaluateWsCommand("zone/list", {}, READ_ONLY)).toMatchObject({ allowed: true, scope: "read" });
	});

	it("needs both write flags for a write", () => {
		const refused = evaluateWsCommand("zone/create", {}, READ_ONLY);
		expect(refused.allowed).toBe(false);
		expect(refused.reason).toMatch(/HA_ALLOW_WRITE/);
		const onlyWrite = { ...READ_ONLY, allowWrite: true };
		expect(evaluateWsCommand("zone/create", {}, onlyWrite).reason).toMatch(/HA_ALLOW_CONFIG_WRITE/);
		expect(evaluateWsCommand("zone/create", {}, OPEN).allowed).toBe(true);
	});

	it.each(["auth/long_lived_access_token", "auth/sign_path", "debug_console/execute", "debug_console/info"])(
		"refuses %s to everyone",
		(type) => {
			const decision = evaluateWsCommand(type, {}, NO_DENY);
			expect(decision.allowed).toBe(false);
			expect(decision.reason).toMatch(/never available/);
		}
	);

	it.each(["call_service", "execute_script", "subscribe_events", "Config/x", "../x"])(
		"refuses the bare or malformed type %s",
		(type) => {
			expect(evaluateWsCommand(type, {}, NO_DENY).allowed).toBe(false);
		}
	);

	it("allows the one bare read the portal allows", () => {
		expect(evaluateWsCommand("extract_from_target", {}, READ_ONLY).allowed).toBe(true);
	});

	it("refuses a namespace that is a denied domain, even with every flag on", () => {
		const decision = evaluateWsCommand("camera/stream", { entity_id: "camera.door" }, OPEN);
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toMatch(/HA_DENY_DOMAINS/);
		expect(evaluateWsCommand("camera/stream", {}, NO_DENY).allowed).toBe(true);
	});
});
