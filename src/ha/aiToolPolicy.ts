import type { SafetyConfig } from "../config.js";
import { evaluateAiTools, evaluateRadioService, type WriteDecision } from "../safety.js";
import { RADIO_SERVICES } from "../tools/radioPolicy.js";

/**
 * Running the AI tools other integrations offer Home Assistant's assistants:
 * the "Use other integrations' AI tools" tick on a Vome key (ha:tools),
 * HA_ALLOW_AI_TOOLS locally. Mirrors the portal's `ha_ws_command.ai_tool_names`
 * and `ha_proxy_api._refuse_ai_tool`; tests/aiTools.test.ts carries the
 * portal's table (tests/test_ha_tools_tick.py), so change the two together.
 *
 * What such a tool does happens inside the home, where nothing here can see
 * it. The arguments are all there is to go on, so a lock, or a service that
 * changes a radio network, named in them needs that permission as well.
 */

export const AI_TOOL_LIST = "vomesync/llm_tools/list";
export const AI_TOOL_CALL = "vomesync/llm_tools/call";
export const TOOLS_TICK_LABEL = "Use other integrations' AI tools";

const NAMED = /(?<![a-z0-9_.])([a-z][a-z0-9_]*)\.([a-z0-9_]+)/g;

/** Every `domain.name` in the arguments (entity ids and actions look alike), as [domain, name]. */
export function namedInArgs(args: unknown): [string, string][] {
	const found: [string, string][] = [];
	const walk = (node: unknown): void => {
		if (typeof node === "string") {
			for (const match of node.toLowerCase().matchAll(NAMED)) found.push([match[1]!, match[2]!]);
		} else if (Array.isArray(node)) {
			node.forEach(walk);
		} else if (node && typeof node === "object") {
			for (const [key, value] of Object.entries(node)) {
				walk(key);
				walk(value);
				if (["domain", "domains"].includes(key.toLowerCase())) {
					for (const one of Array.isArray(value) ? value : [value]) {
						if (typeof one === "string") found.push([one.trim().toLowerCase(), ""]);
					}
				}
			}
		}
	};
	walk(args);
	return found;
}

/** The local gate for one call; null when `type` is not one. */
export function aiToolDecision(
	type: string,
	safety: SafetyConfig,
	command?: Record<string, unknown>
): WriteDecision | null {
	if (type !== AI_TOOL_CALL) return null;
	const allowed = evaluateAiTools(safety);
	if (!allowed.allowed) return allowed;
	const named = namedInArgs(command?.args);
	const denied = [...new Set(named.map(([domain]) => domain).filter((d) => safety.denyDomains.includes(d)))].sort();
	if (denied.length > 0) {
		return {
			allowed: false,
			reason: `What you asked this AI tool to do names ${denied.join(", ")}, which is in HA_DENY_DOMAINS.`
		};
	}
	if (named.some(([domain, service]) => RADIO_SERVICES.has(`${domain}.${service}`))) {
		return evaluateRadioService(safety);
	}
	return allowed;
}
