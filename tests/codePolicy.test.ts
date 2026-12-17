import { describe, expect, it } from "vitest";
import { codeInstallNeedsTick } from "../src/ha/codePolicy.js";
import { evaluateWsCommand, inferWsScope } from "../src/ha/wsPolicy.js";
import { loadConfig } from "../src/config.js";

// The same table as the portal's tests/test_ha_code_tick.py: keep them in step.
const INSTALLS: Record<string, unknown>[] = [
	{ type: "lovelace/resources/create", res_type: "module", url: "/hacsfiles/card.js" },
	{ type: "lovelace/resources/update", resource_id: "r1", url: "https://evil.example/x.js" },
	{ type: "marketplace/repository/install", repository: "123" },
	{ type: "hacs/repository/download", repository: "123" },
	{ type: "hacs/repositories/add", repository: "someone/card", category: "plugin" },
	{ type: "supervisor/api", endpoint: "/store/addons/a0d7b954_ssh/install", method: "post" },
	{ type: "supervisor/api", endpoint: "/addons/local_thing/rebuild", method: "post" },
	{ type: "supervisor/api", endpoint: "/store/repositories", method: "post", data: { repository: "https://github.com/someone/addons" } },
	{ type: "supervisor/api", endpoint: "/store/addons/deadbeef_vome/install", method: "post" }
];
const NOT_INSTALLS: Record<string, unknown>[] = [
	{ type: "lovelace/resources/delete", resource_id: "r1" },
	{ type: "marketplace/repository/uninstall", repository: "123" },
	{ type: "hacs/repository/remove", repository: "123" },
	{ type: "supervisor/api", endpoint: "/store/addons/b1bff62e_vome/install", method: "post" },
	{ type: "supervisor/api", endpoint: "/store/repositories", method: "post", data: { repository: "https://github.com/Vortitron/VomeSync.git" } },
	{ type: "supervisor/api", endpoint: "/addons/a0d7b954_ssh/restart", method: "post" },
	{ type: "supervisor/api", endpoint: "/store/addons/a0d7b954_ssh/install", method: "get" }
];
const isRead = (t: string, c?: Record<string, unknown>) => inferWsScope(t, c ?? {}) === "read";

describe("installing third-party code (the ha:code tick, HA_ALLOW_CODE)", () => {
	it.each(INSTALLS)("needs the tick: %o", (command) => {
		expect(codeInstallNeedsTick(command.type as string, command, isRead)).toBe(true);
	});

	it.each(NOT_INSTALLS)("needs no tick: %o", (command) => {
		expect(codeInstallNeedsTick(command.type as string, command, isRead)).toBe(false);
	});

	it("is off in direct mode and refused with the tick named, even with config writes on", () => {
		const safety = loadConfig({ HA_URL: "http://h", HA_TOKEN: "t", HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" }).safety;
		expect(safety.allowCode).toBe(false);
		const decision = evaluateWsCommand("lovelace/resources/create", INSTALLS[0] as Record<string, unknown>, safety);
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("HA_ALLOW_CODE");
		expect(evaluateWsCommand("lovelace/resources/create", INSTALLS[0] as Record<string, unknown>, { ...safety, allowCode: true }).allowed).toBe(true);
	});

	it("leaves the decision to the key through Vome", () => {
		const brokered = { VOMEHOME_TOKEN: "vh_x", VOMEHOME_INSTANCE_ID: "i1" };
		expect(loadConfig(brokered).safety.allowCode).toBe(true);
		expect(loadConfig({ ...brokered, HA_ALLOW_CODE: "false" }).safety.allowCode).toBe(false);
	});

	it("also gates a radio change through the generic command now", () => {
		const safety = loadConfig({ HA_URL: "http://h", HA_TOKEN: "t", HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" }).safety;
		const decision = evaluateWsCommand("zha/devices/permit", { type: "zha/devices/permit", duration: 60 }, safety);
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("HA_ALLOW_RADIO");
	});
});
