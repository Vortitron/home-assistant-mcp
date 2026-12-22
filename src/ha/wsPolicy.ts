import type { SafetyConfig } from "../config.js";
import { evaluateCodeInstall, evaluateConfigWrite, evaluateRadioWrite, type WriteDecision } from "../safety.js";
import { radioWriteNeedsTick } from "../tools/radioPolicy.js";
import { aiToolDecision } from "./aiToolPolicy.js";
import { codeInstallNeedsTick } from "./codePolicy.js";

/**
 * Which Home Assistant WebSocket commands read and which change something.
 *
 * A port of the Vome portal's `infer_ws_scope` (portal/ha_ws_command.py in
 * Vortitron/VomeHome). Through Vome the portal decides, per key, and refuses
 * on its own; this copy exists so a direct connection (HA_URL + HA_TOKEN)
 * refuses the same commands under the local HA_ALLOW_* flags, and so
 * ha_list_ws_commands can tell an agent beforehand which commands will need
 * Configure. tests/wsPolicy.test.ts carries the portal's test table; change
 * the two together.
 */

export type WsScope = "read" | "write";

const LOVELACE_READ = new Set(["lovelace/dashboards/list", "lovelace/config", "lovelace/resources"]);
const LOVELACE_WRITE = new Set([
	"lovelace/config/save",
	"lovelace/dashboards/create",
	"lovelace/dashboards/delete",
	"lovelace/dashboards/update"
]);
const HACS_READ = new Set([
	"hacs/info",
	"hacs/repositories/list",
	"hacs/repositories/removed",
	"hacs/repository/info",
	"hacs/repository/release_notes",
	"hacs/repository/releases",
	"hacs/critical/list"
]);
const MARKETPLACE_READ = new Set([
	"marketplace/info",
	"marketplace/repositories/list",
	"marketplace/repositories/removed",
	"marketplace/repository/info",
	"marketplace/repository/releases",
	"marketplace/critical/list"
]);
const MATTER_READ = new Set(["matter/node_diagnostics"]);
const EXPOSE_READ = new Set(["homeassistant/expose_entity/list", "homeassistant/expose_new_entities/get"]);
const CONFIG_ENTRY_READ = new Set([
	"config_entries/get",
	"config_entries/get_single",
	"config_entries/flow/progress",
	"config_entries/subentries/list"
]);
/** Core commands with no namespace that only read. Every other bare one is refused. */
export const BARE_READ_COMMANDS = new Set(["extract_from_target"]);
/** blueprint/substitute only renders a blueprint's config; the portal uses it to check what one reaches. */
const CONFIG_READ = new Set(["automation/config", "script/config", "blueprint/substitute"]);
const WRITE_MARKERS = ["/save", "/create", "/delete", "/update", "/set", "/remove", "/reload"];
/** Refused to every key: they would issue a Home Assistant credential, or run code in Core. */
export const DENIED_PREFIXES = ["auth/", "debug_console/"];
const READ_SHAPE =
	/(^|\/)(list|get|info|details|search|related|diagnostics|progress|releases|release_notes|removed|get_[a-z_]+|list_[a-z_]+|[a-z_]+_during_period)$/;
/** What a command type has to look like (the portal's _WS_TYPE_RE). */
export const WS_TYPE = /^[a-z][a-z0-9_]*\/[a-z0-9_./-]{0,120}$/;

/** The portal's sensitive domains (ha_operations.DENY_DOMAINS): each needs its own tick on a key. */
export const PORTAL_SENSITIVE_DOMAINS: readonly string[] = ["lock", "alarm_control_panel", "cover", "valve", "camera"];

export function isDeniedWsCommand(type: string): boolean {
	return DENIED_PREFIXES.some((prefix) => type.startsWith(prefix));
}

/** Whether `type` reads or writes, as the portal decides it. An unknown verb is a write. */
export function inferWsScope(type: string, command: Record<string, unknown> = {}): WsScope {
	if (isDeniedWsCommand(type)) return "write";
	if (BARE_READ_COMMANDS.has(type) || CONFIG_READ.has(type) || LOVELACE_READ.has(type)) return "read";
	if (LOVELACE_WRITE.has(type)) return "write";
	if (type === "supervisor/api") {
		const method = String(command.method ?? "get").toLowerCase();
		return ["get", "head", "options"].includes(method) ? "read" : "write";
	}
	if (type.startsWith("config_entries/")) return CONFIG_ENTRY_READ.has(type) ? "read" : "write";
	if (type.startsWith("hacs/")) return HACS_READ.has(type) ? "read" : "write";
	if (type.startsWith("marketplace/")) return MARKETPLACE_READ.has(type) ? "read" : "write";
	if (type.startsWith("config/auth/") || type.startsWith("config/auth_provider/")) {
		return type === "config/auth/list" ? "read" : "write";
	}
	if (type.startsWith("matter/")) return MATTER_READ.has(type) ? "read" : "write";
	if (type.startsWith("homeassistant/expose_entity") || type.startsWith("homeassistant/expose_new_entities")) {
		return EXPOSE_READ.has(type) ? "read" : "write";
	}
	const lower = type.toLowerCase();
	if (WRITE_MARKERS.some((marker) => lower.includes(marker))) return "write";
	if (READ_SHAPE.test(lower)) return "read";
	return "write";
}

/**
 * Radio namespaces (Zigbee, Z-Wave, Thread, Matter). Pairing a device or
 * resetting a controller is more than ordinary configuration, so these get
 * their own decision here. Returns null for "no extra rule", or a refusal.
 *
 * The hook for the radio tools' own tick: they decide what a radio command
 * needs beyond inferWsScope. Until then nothing extra is asked locally, and
 * the portal's rules still apply through Vome.
 */
export function radioWsDecision(
	type: string,
	safety: SafetyConfig,
	command?: Record<string, unknown>
): WriteDecision | null {
	return radioWriteNeedsTick(type, command) ? evaluateRadioWrite(safety) : null;
}

/** The "Install third-party code" tick's local twin (ha/codePolicy.ts). */
export function codeWsDecision(
	type: string,
	safety: SafetyConfig,
	command?: Record<string, unknown>
): WriteDecision | null {
	const isRead = (t: string, c?: Record<string, unknown>) => inferWsScope(t, c ?? {}) === "read";
	return codeInstallNeedsTick(type, command, isRead) ? evaluateCodeInstall(safety) : null;
}

export interface WsDecision extends WriteDecision {
	scope: WsScope;
}

/**
 * The local gate for one WebSocket command, mirroring the portal's: a bad or
 * bare type and the denied prefixes are refused; a namespace that is a
 * denied domain (camera/stream is a camera) is refused; reads pass; writes
 * need HA_ALLOW_WRITE and HA_ALLOW_CONFIG_WRITE.
 */
export function evaluateWsCommand(
	type: string,
	command: Record<string, unknown>,
	safety: SafetyConfig
): WsDecision {
	const scope = inferWsScope(type, command);
	if (!WS_TYPE.test(type) && !BARE_READ_COMMANDS.has(type)) {
		return {
			allowed: false,
			scope,
			reason:
				`'${type}' is not a command this tool sends: it needs a namespace ('config/area_registry/list'). ` +
				"Call services with ha_call_service, where the device rules apply."
		};
	}
	if (isDeniedWsCommand(type)) {
		return {
			allowed: false,
			scope,
			reason: `'${type}' is never available: it would issue a Home Assistant credential or run code in Core.`
		};
	}
	const namespace = type.split("/", 1)[0]!;
	if (safety.denyDomains.includes(namespace)) {
		return {
			allowed: false,
			scope,
			reason: `'${type}' reaches ${namespace} devices, and '${namespace}' is in HA_DENY_DOMAINS.`
		};
	}
	const radio = radioWsDecision(type, safety, command);
	if (radio && !radio.allowed) {
		return { ...radio, scope };
	}
	const code = codeWsDecision(type, safety, command);
	if (code && !code.allowed) {
		return { ...code, scope };
	}
	const aiTool = aiToolDecision(type, safety, command);
	if (aiTool && !aiTool.allowed) {
		return { ...aiTool, scope };
	}
	if (scope === "read") {
		return { allowed: true, scope, reason: "ok" };
	}
	return { ...evaluateConfigWrite(safety), scope };
}
