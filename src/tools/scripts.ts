import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { bestPracticeReply } from "../guidance/register.js";
import { changedSince, ifRevisionSchema, revisionOf } from "./revision.js";

/**
 * Scripts, by the same config API as automations.
 *
 * Without these, a step several automations share ("raise the desired
 * temperature") had to be copied into each of them, because the only other
 * way to add a script was rewriting the whole of scripts.yaml. A script is
 * called with script.<id> or the script.turn_on service, so the shared step
 * lives in one place.
 */

const SCRIPT_ID = /^[a-z0-9_]{1,128}$/;

/** "script.raise_heat" or "raise_heat" → "raise_heat". */
function scriptIdOf(value: string): string {
	return value.startsWith("script.") ? value.slice("script.".length) : value;
}

const scriptIdSchema = z
	.string()
	.describe("Script id: the key in scripts.yaml and the object id of script.<id>, e.g. 'raise_heat'. 'script.raise_heat' also works.");

export function registerScriptTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_get_script",
		{
			title: "Get script config",
			description:
				"Get a script's full configuration (alias, sequence, fields, mode). List scripts with " +
				"ha_list_entities domain='script'.",
			inputSchema: { script: scriptIdSchema },
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ script }) =>
			runTool(ctx.logger, "ha_get_script", async () => {
				const id = scriptIdOf(script);
				if (!SCRIPT_ID.test(id)) {
					return errorResult(`'${script}' is not a script id: lowercase letters, digits and underscores only.`);
				}
				const config = await ctx.rest.getScriptConfig(id);
				return jsonResult({ id, revision: revisionOf(config), config });
			})
	);

	server.registerTool(
		"ha_set_script",
		{
			title: "Create or update script",
			description:
				"Create or update a script by id. 'config' is the script body ({ alias, sequence, fields, " +
				"mode, ... }); Home Assistant reloads scripts after saving. Use it for a step several " +
				"automations share, then call it from each with action 'script.<id>'. " +
				"Through Vome the portal checks what its sequence reaches, saving it and running it alike: a step that " +
				"reaches a lock, alarm, cover, valve or camera (by entity, device, area, another script or a scene) needs " +
				"that device's tick on the key as well as ha:config, and a templated action or target is refused while " +
				"any of them is not ticked. The refusal names the key and the tick to change on vome.io. " +
				"The reply carries best_practice warnings with the guide section for each; they never block the save, and check_only: true returns them without saving. Requires " +
				"HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true on a direct connection.",
			inputSchema: {
				script_id: scriptIdSchema,
				config: z
					.record(z.string(), z.unknown())
					.describe("Script config object: { alias, sequence, fields, mode, ... }."),
				check_only: z
					.boolean()
					.optional()
					.describe("Only run the best-practice check and return its warnings; save nothing (needs no write access)."),
				if_revision: ifRevisionSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ script_id, config, check_only, if_revision }) =>
			runTool(ctx.logger, "ha_set_script", async () => {
				if (check_only) {
					return jsonResult({ saved: false, script_id, ...(await bestPracticeReply(ctx, "script", config, false)) });
				}
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const id = scriptIdOf(script_id);
				if (!SCRIPT_ID.test(id)) {
					return errorResult(`'${script_id}' is not a script id: lowercase letters, digits and underscores only.`);
				}
				const changed = await changedSince(if_revision, "ha_get_script", () => ctx.rest.getScriptConfig(id));
				if (changed) return changed;
				const result = await ctx.rest.upsertScriptConfig(id, config);
				return jsonResult({
					saved: true,
					script_id: id,
					result,
					hint: `Run it with ha_call_service script.${id}, or check it with ha_get_state script.${id}.`,
					...(await bestPracticeReply(ctx, "script", config, true))
				});
			})
	);

	server.registerTool(
		"ha_delete_script",
		{
			title: "Delete script",
			description:
				"Delete a script by id. Automations that call it will fail at that step, so remove those " +
				"calls first. Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: { script_id: scriptIdSchema },
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ script_id }) =>
			runTool(ctx.logger, "ha_delete_script", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const id = scriptIdOf(script_id);
				if (!SCRIPT_ID.test(id)) {
					return errorResult(`'${script_id}' is not a script id: lowercase letters, digits and underscores only.`);
				}
				const result = await ctx.rest.deleteScriptConfig(id);
				return jsonResult({ deleted: true, script_id: id, result });
			})
	);
}
