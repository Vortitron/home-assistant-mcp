import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";

/**
 * Undo, kept by Vome's broker rather than by this server.
 *
 * Every configuration change any key makes to a home through Vome (this
 * server, the hosted one, curl, a phone line) passes the portal's broker. It
 * keeps a copy of the old version *in the home* (`/config/.vome/changes/`),
 * notes on vome.io which object changed, when and by which key, and can put
 * the old version back. The owner sees the same list, with Undo buttons, on
 * the home's page on vome.io. These two tools are the agent's side of it.
 *
 * On a direct connection nothing passes Vome, so there is nothing to list.
 */

export const NEEDS_VOME =
	"Undo is kept by Vome: it records changes as they pass through Vome's broker. On a direct connection " +
	"(HA_URL + HA_TOKEN) nothing passes Vome, so there is no change list and nothing to undo. Connect " +
	"through Vome (VOMEHOME_TOKEN + VOMEHOME_INSTANCE) to get it.";

export const CHANGE_KINDS = [
	"automation",
	"script",
	"scene",
	"dashboard",
	"dashboard_resource",
	"helper",
	"person",
	"zone",
	"area",
	"floor",
	"label",
	"category",
	"entity_registry",
	"device_registry",
	"energy",
	"config_file"
] as const;

export function registerChangeTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"vome_list_changes",
		{
			title: "List changes made by keys",
			description:
				"List the configuration changes keys have made to this home through Vome, newest first: when, which " +
				"key and client, what changed (automation, script, scene, dashboard, helper, area, label, entity or " +
				"device settings, energy settings, a file), and whether it can be undone. Every change any of the " +
				"owner's keys makes is recorded, whichever program used the key, and is listed on vome.io on the " +
				"home's page, where the owner can undo it too. Vome keeps only which object changed; the copy of " +
				"the old version stays in the home. Service calls (turning devices on and off) are not listed. " +
				"Needs ha:read on the home. Brokered (Vome) connections only.",
			inputSchema: {
				key: z
					.string()
					.max(80)
					.optional()
					.describe('Only changes made with this key id, or "mine" for the key this server uses.'),
				kind: z.enum(CHANGE_KINDS).optional().describe("Only this kind of object."),
				target: z
					.string()
					.max(400)
					.optional()
					.describe("Only changes to this object: an automation id, an entity id, an area id, a file path…"),
				limit: z.number().int().min(1).max(200).optional().describe("How many (default 50).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ key, kind, target, limit }) =>
			runTool(ctx.logger, "vome_list_changes", async () => {
				if (!ctx.config.brokered) return errorResult(NEEDS_VOME);
				return jsonResult(await ctx.vomehome.listChanges(ctx.instances.activeId(), { key, kind, target, limit }));
			})
	);

	server.registerTool(
		"vome_undo_change",
		{
			title: "Undo a change",
			description:
				"Undo one change from vome_list_changes: Vome puts back the version from before it, using the copy it " +
				"kept in the home. The undo is checked by Vome like the change was: it needs the same tick on the " +
				"home (Configure, or Files for a file), which the owner sets per key on vome.io, and a refusal says " +
				"which tick to change. If the object has changed again since, the undo is refused and the reply shows " +
				"what it is now next to what the change left; pass force: true only once the user has seen that and " +
				"wants the older version anyway. The undo is recorded as a change of its own, so it can be undone too. " +
				"Brokered (Vome) connections only.",
			inputSchema: {
				change_id: z.string().regex(/^[a-f0-9]{32}$/).describe("The change's id, from vome_list_changes."),
				force: z
					.boolean()
					.optional()
					.describe("Undo even if the object has changed since (throws that later change away).")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		async ({ change_id, force }) =>
			runTool(ctx.logger, "vome_undo_change", async () => {
				if (!ctx.config.brokered) return errorResult(NEEDS_VOME);
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) return errorResult(`Refused: ${decision.reason}`);
				const result = await ctx.vomehome.undoChange(ctx.instances.activeId(), change_id, force === true);
				if (result.ok === false) {
					return { ...jsonResult(result), isError: true };
				}
				return jsonResult(result);
			})
	);
}
