import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, toErrorMessage, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE } from "./wsCommands.js";

/**
 * Smaller pieces of Home Assistant's configuration that were only reachable
 * in the UI: removing a device, turning an integration off and on, ignoring
 * a discovery, and finding what uses an entity, device or area.
 */

/** Home Assistant's refusal when an integration keeps its devices itself. */
const NO_DEVICE_REMOVAL = /does not support device removal/i;

/** What search/related can be asked about (Home Assistant 2026.x). */
export const RELATED_ITEM_TYPES = [
	"entity",
	"device",
	"area",
	"floor",
	"label",
	"automation",
	"automation_blueprint",
	"script",
	"script_blueprint",
	"scene",
	"group",
	"person",
	"config_entry",
	"integration"
] as const;

export function registerConfigObjectTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_remove_device",
		{
			title: "Remove device",
			description:
				"Remove a device from Home Assistant, as the device page's 'Delete' does: for an orphaned or " +
				"replaced device. It is taken off each of its integrations (or just config_entry_id), and goes " +
				"when none is left. Only integrations that allow it (ESPHome, MQTT, ZHA and Matter among them); " +
				"others keep their devices in step with the hub, and the reply says so. " +
				CONFIGURE_NOTE,
			inputSchema: {
				device_id: z.string().min(1).describe("Device id from ha_list_devices."),
				config_entry_id: z.string().optional().describe("Only take it off this integration entry.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ device_id, config_entry_id }) =>
			runTool(ctx.logger, "ha_remove_device", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const device = (await ctx.ws.listDevices()).find((d) => d.id === device_id);
				if (!device) {
					return errorResult(`No device '${device_id}'. Find it with ha_list_devices.`);
				}
				const entries = Array.isArray(device.config_entries) ? (device.config_entries as string[]) : [];
				const targets = config_entry_id ? [config_entry_id] : entries;
				if (config_entry_id && !entries.includes(config_entry_id)) {
					return errorResult(`Device '${device_id}' does not belong to config entry '${config_entry_id}'. Its entries: ${entries.join(", ") || "none"}.`);
				}
				if (targets.length === 0) {
					return errorResult(`Device '${device_id}' belongs to no integration, so Home Assistant has nothing to remove it from.`);
				}
				const removed: string[] = [];
				const refused: { config_entry_id: string; reason: string }[] = [];
				for (const entry of targets) {
					try {
						await ctx.rest.sendWsCommand({
							type: "config/device_registry/remove_config_entry",
							device_id,
							config_entry_id: entry
						});
						removed.push(entry);
					} catch (error) {
						const message = toErrorMessage(error);
						if (!NO_DEVICE_REMOVAL.test(message)) throw error;
						refused.push({
							config_entry_id: entry,
							reason:
								"This integration does not let you remove its devices: it adds and removes them as the " +
								"hub or account reports them. Remove the device there, or delete the integration entry."
						});
					}
				}
				const name = device.name_by_user ?? device.name ?? device_id;
				if (removed.length === 0) {
					return errorResult(`Not removed: ${name}. ${refused.map((r) => r.reason).join(" ")}`);
				}
				return jsonResult({
					device_id,
					name,
					removed_from: removed,
					...(refused.length > 0 ? { kept_by: refused } : {}),
					gone: removed.length === entries.length
				});
			})
	);

	server.registerTool(
		"ha_set_config_entry_enabled",
		{
			title: "Enable or disable integration entry",
			description:
				"Turn an integration entry off (its devices and entities go unavailable, nothing is deleted) or " +
				"back on. Entry ids are in ha_list_config_entries. The reply says when Home Assistant needs a " +
				"restart for it. " +
				CONFIGURE_NOTE,
			inputSchema: {
				entry_id: z.string().min(1).describe("Config entry id."),
				enabled: z.boolean().describe("false to disable, true to enable.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ entry_id, enabled }) =>
			runTool(ctx.logger, "ha_set_config_entry_enabled", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const result = await ctx.rest.sendWsCommand<{ require_restart?: boolean }>({
					type: "config_entries/disable",
					entry_id,
					disabled_by: enabled ? null : "user"
				});
				return jsonResult({ entry_id, enabled, require_restart: result?.require_restart ?? false });
			})
	);

	server.registerTool(
		"ha_ignore_discovery",
		{
			title: "Ignore discovered integration",
			description:
				"Ignore something Home Assistant discovered (a flow from ha_list_discovery_flows), so it stops " +
				"offering it. It is kept as an ignored entry; delete that entry with ha_delete_config_entry to be " +
				"offered it again. " +
				CONFIGURE_NOTE,
			inputSchema: {
				flow_id: z.string().min(1).describe("flow_id from ha_list_discovery_flows."),
				title: z.string().optional().describe("Name the ignored entry is listed under; defaults to the integration.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async ({ flow_id, title }) =>
			runTool(ctx.logger, "ha_ignore_discovery", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				let name = title;
				if (!name) {
					const flows = await ctx.rest.sendWsCommand<{ flow_id?: string; handler?: string }[]>({
						type: "config_entries/flow/progress"
					});
					const flow = (Array.isArray(flows) ? flows : []).find((f) => f.flow_id === flow_id);
					if (!flow) {
						return errorResult(`No discovery '${flow_id}' in progress. List them with ha_list_discovery_flows.`);
					}
					name = flow.handler ?? flow_id;
				}
				await ctx.rest.sendWsCommand({ type: "config_entries/ignore_flow", flow_id, title: name });
				return jsonResult({ ignored: true, flow_id, title: name });
			})
	);

	server.registerTool(
		"ha_search_related",
		{
			title: "Find what uses something",
			description:
				"Find what relates to an entity, device, area, automation, scene, blueprint and so on: which " +
				"automations, scripts and scenes use it, which device and area it is in, which integration it " +
				"comes from. Home Assistant's own 'Related' search, so it covers configs made in the UI and in " +
				"YAML. Use it before renaming or deleting something.",
			inputSchema: {
				item_type: z.enum(RELATED_ITEM_TYPES).describe("What item_id is."),
				item_id: z
					.string()
					.min(1)
					.describe("Its id: an entity id, device id, area id, config entry id, integration domain, or a blueprint path.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ item_type, item_id }) =>
			runTool(ctx.logger, "ha_search_related", async () => {
				const related = await ctx.rest.sendWsCommand<Record<string, string[]>>({
					type: "search/related",
					item_type,
					item_id
				});
				const groups = related && typeof related === "object" ? related : {};
				const total = Object.values(groups).reduce((n, ids) => n + (Array.isArray(ids) ? ids.length : 0), 0);
				return jsonResult({ item_type, item_id, total, related: groups });
			})
	);
}
