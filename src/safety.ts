import type { SafetyConfig } from "./config.js";

/**
 * Central write-guard. Every state-changing tool routes through these helpers so
 * the safety policy lives in exactly one place and is trivially unit-testable.
 */

export interface WriteDecision {
	allowed: boolean;
	reason: string;
}

const OK = "ok";

export function extractDomain(entityIdOrDomain: string): string {
	const trimmed = entityIdOrDomain.trim().toLowerCase();
	const dotIndex = trimmed.indexOf(".");
	return dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
}

export function evaluateDomainWrite(domain: string, safety: SafetyConfig): WriteDecision {
	const normalised = extractDomain(domain);
	if (!safety.allowWrite) {
		return {
			allowed: false,
			reason:
				"Writes are disabled. Set HA_ALLOW_WRITE=true to allow state-changing operations."
		};
	}
	if (safety.denyDomains.includes(normalised)) {
		return {
			allowed: false,
			reason: `Domain '${normalised}' is in HA_DENY_DOMAINS and cannot be modified. Remove it from the deny-list to allow this.`
		};
	}
	if (safety.allowDomains.length > 0 && !safety.allowDomains.includes(normalised)) {
		return {
			allowed: false,
			reason: `Domain '${normalised}' is not in HA_ALLOW_DOMAINS (an allow-list is active). Add it to HA_ALLOW_DOMAINS to allow this.`
		};
	}
	return { allowed: true, reason: OK };
}

export function evaluateConfigWrite(safety: SafetyConfig): WriteDecision {
	if (!safety.allowWrite) {
		return {
			allowed: false,
			reason: "Writes are disabled. Set HA_ALLOW_WRITE=true to allow editing configuration."
		};
	}
	if (!safety.allowConfigWrite) {
		return {
			allowed: false,
			reason:
				"Config editing is disabled. Set HA_ALLOW_CONFIG_WRITE=true to allow editing automations, scripts, scenes and dashboards."
		};
	}
	return { allowed: true, reason: OK };
}

/**
 * Diagnostic writes: clearing the system-log buffer and changing logger levels.
 * They touch no entity, so the domain deny/allow lists don't apply — but they do
 * change Home Assistant, so `HA_ALLOW_WRITE` still gates them.
 */
export function evaluateDiagnosticWrite(safety: SafetyConfig): WriteDecision {
	if (!safety.allowWrite) {
		return {
			allowed: false,
			reason:
				"Writes are disabled. Set HA_ALLOW_WRITE=true to clear the log buffer or change log levels."
		};
	}
	return { allowed: true, reason: OK };
}

const RADIO_OFF =
	"Changing Zigbee, Z-Wave, Matter and Thread networks is off. Set HA_ALLOW_RADIO=true to allow pairing, " +
	"removing devices and changing their settings (through Vome, the API key's own " +
	'"Change Zigbee, Z-Wave, Matter and Thread networks" tick decides instead).';

/**
 * Changing a Zigbee, Z-Wave, Matter or Thread network: pairing, removing a
 * node, setting Z-Wave configuration parameters, reading a network key.
 * Needs config writes and HA_ALLOW_RADIO. Through Vome the API key's own
 * tick is the real boundary and the portal refuses without it; this is the
 * same shape locally, and the only guard in direct mode.
 */
export function evaluateRadioWrite(safety: SafetyConfig): WriteDecision {
	const config = evaluateConfigWrite(safety);
	if (!config.allowed) {
		return config;
	}
	return safety.allowRadio === true ? { allowed: true, reason: OK } : { allowed: false, reason: RADIO_OFF };
}

/**
 * A service that changes a radio network (`zha.permit`, `zwave_js.set_config_parameter`, …;
 * see radioPolicy.RADIO_SERVICES). Service calls need writes, which the caller
 * has already checked; this adds HA_ALLOW_RADIO, as the portal adds ha:radio.
 */
export function evaluateRadioService(safety: SafetyConfig): WriteDecision {
	return safety.allowRadio === true ? { allowed: true, reason: OK } : { allowed: false, reason: RADIO_OFF };
}

const CODE_OFF =
	"Installing third-party code is off. Set HA_ALLOW_CODE=true to allow custom cards' JavaScript, Marketplace " +
	"and HACS downloads and add-ons (through Vome, the API key's own \"Install third-party code\" tick decides " +
	"instead).";

/**
 * Installing someone else's code into the home (see ha/codePolicy.ts).
 * Needs config writes and HA_ALLOW_CODE; through Vome the key's
 * "Install third-party code" tick is the real boundary.
 */
export function evaluateCodeInstall(safety: SafetyConfig): WriteDecision {
	const config = evaluateConfigWrite(safety);
	if (!config.allowed) {
		return config;
	}
	return safety.allowCode === true ? { allowed: true, reason: OK } : { allowed: false, reason: CODE_OFF };
}

const AI_TOOLS_OFF =
	"Running other integrations' AI tools is off. Set HA_ALLOW_AI_TOOLS=true to allow it (through Vome, the API " +
	"key's own \"Use other integrations' AI tools\" tick decides instead). They act inside Home Assistant, where " +
	"the other limits here cannot hold them.";

/**
 * Running a tool another integration offers assistants (see ha/aiToolPolicy.ts).
 * Needs config writes and HA_ALLOW_AI_TOOLS; through Vome the key's
 * "Use other integrations' AI tools" tick is the real boundary.
 */
export function evaluateAiTools(safety: SafetyConfig): WriteDecision {
	const config = evaluateConfigWrite(safety);
	if (!config.allowed) {
		return config;
	}
	return safety.allowAiTools === true ? { allowed: true, reason: OK } : { allowed: false, reason: AI_TOOLS_OFF };
}
