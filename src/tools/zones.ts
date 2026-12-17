import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE } from "./wsCommands.js";

/**
 * Zones (zone/*): the places presence automations use ("when anyone gets to
 * work"). Only zones made in the UI can be changed this way. The home zone is
 * the home's own location, set in Settings → System → General, and a zone in
 * YAML lives in its file.
 */

interface StoredZone {
	id: string;
	name: string;
	latitude: number;
	longitude: number;
	radius?: number;
	passive?: boolean;
	icon?: string;
}

const HOME_ZONE_NOTE =
	"The home zone is the home's own location and radius: change it in Settings → System → General " +
	"(or with ha_ws_command config/core/update { latitude, longitude, radius }), not as a zone.";

const zoneIdSchema = z.string().min(1).describe("Zone id from ha_list_zones (not the entity id).");

function isHomeZone(zoneId: string): boolean {
	return zoneId === "home" || zoneId === "zone.home";
}

export function registerZoneTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_zones",
		{
			title: "List zones",
			description:
				"List the home's zones with position and radius. 'editable' zones were made in the UI and can be " +
				"changed with ha_set_zone; the home zone and YAML zones are listed read-only.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_list_zones", async () => {
				const stored = await ctx.rest.sendWsCommand<StoredZone[]>({ type: "zone/list" });
				const editable = (Array.isArray(stored) ? stored : []).map((z) => ({ ...z, editable: true }));
				const states = await ctx.rest.getStates();
				const fixed = states
					.filter((s) => s.entity_id.startsWith("zone.") && s.attributes?.editable !== true)
					.map((s) => ({
						entity_id: s.entity_id,
						name: s.attributes?.friendly_name,
						latitude: s.attributes?.latitude,
						longitude: s.attributes?.longitude,
						radius: s.attributes?.radius,
						passive: s.attributes?.passive,
						editable: false,
						...(s.entity_id === "zone.home" ? { note: HOME_ZONE_NOTE } : {})
					}));
				return jsonResult({ count: editable.length + fixed.length, zones: [...editable, ...fixed] });
			})
	);

	server.registerTool(
		"ha_set_zone",
		{
			title: "Create or update zone",
			description:
				"Create a zone (leave zone_id out) or change one made in the UI. Radius is in metres. A passive " +
				"zone triggers automations but nobody shows as being in it. The home zone cannot be changed " +
				"here. " +
				CONFIGURE_NOTE,
			inputSchema: {
				zone_id: zoneIdSchema.optional(),
				name: z.string().min(1).optional().describe("Zone name; needed when creating."),
				latitude: z.number().min(-90).max(90).optional(),
				longitude: z.number().min(-180).max(180).optional(),
				radius: z.number().positive().optional().describe("Metres (Home Assistant's default is 100)."),
				passive: z.boolean().optional(),
				icon: z.string().optional().describe("e.g. 'mdi:briefcase'.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ zone_id, name, latitude, longitude, radius, passive, icon }) =>
			runTool(ctx.logger, "ha_set_zone", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (zone_id && isHomeZone(zone_id)) {
					return errorResult(`Refused: ${HOME_ZONE_NOTE}`);
				}
				const fields = Object.fromEntries(
					Object.entries({ name, latitude, longitude, radius, passive, icon }).filter(([, v]) => v !== undefined)
				);
				if (!zone_id) {
					if (name === undefined || latitude === undefined || longitude === undefined) {
						return errorResult("A new zone needs name, latitude and longitude.");
					}
					const created = await ctx.rest.sendWsCommand<StoredZone>({ type: "zone/create", ...fields });
					return jsonResult({ created: true, zone: created });
				}
				if (zone_id.startsWith("zone.")) {
					return errorResult(`'${zone_id}' is an entity id. Use the zone's id from ha_list_zones.`);
				}
				if (Object.keys(fields).length === 0) {
					return errorResult("Nothing to change: give name, latitude, longitude, radius, passive or icon.");
				}
				const updated = await ctx.rest.sendWsCommand<StoredZone>({ type: "zone/update", zone_id, ...fields });
				return jsonResult({ updated: true, zone: updated });
			})
	);

	server.registerTool(
		"ha_delete_zone",
		{
			title: "Delete zone",
			description:
				"Delete a zone made in the UI. Automations that trigger on it stop working. " + CONFIGURE_NOTE,
			inputSchema: { zone_id: zoneIdSchema },
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ zone_id }) =>
			runTool(ctx.logger, "ha_delete_zone", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (isHomeZone(zone_id)) {
					return errorResult(`Refused: ${HOME_ZONE_NOTE}`);
				}
				if (zone_id.startsWith("zone.")) {
					return errorResult(`'${zone_id}' is an entity id. Use the zone's id from ha_list_zones.`);
				}
				await ctx.rest.sendWsCommand({ type: "zone/delete", zone_id });
				return jsonResult({ deleted: true, zone_id });
			})
	);
}
