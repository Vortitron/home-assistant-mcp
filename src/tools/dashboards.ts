import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { bestPracticeReply } from "../guidance/register.js";
import { changedSince, ifRevisionSchema, revisionOf } from "./revision.js";

/** Send a Lovelace WebSocket command (direct WS or VomeHome broker). */
async function lovelaceCommand<T>(
	ctx: ToolContext,
	command: Record<string, unknown>
): Promise<T> {
	return ctx.rest.sendWsCommand<T>(command);
}

export function registerDashboardTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_dashboards",
		{
			title: "List Lovelace dashboards",
			description:
				"List Home Assistant Lovelace dashboards (url_path, title, mode, sidebar visibility). Works in direct HA mode and VomeHome brokered mode.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_list_dashboards", async () => {
				const dashboards = await lovelaceCommand<unknown[]>(ctx, {
					type: "lovelace/dashboards/list"
				});
				const rows = Array.isArray(dashboards) ? dashboards : [];
				return jsonResult({ count: rows.length, dashboards: rows });
			})
	);

	server.registerTool(
		"ha_get_dashboard",
		{
			title: "Get Lovelace dashboard config",
			description:
				"Get the full Lovelace configuration for one dashboard (views, cards, etc.). Use url_path from ha_list_dashboards — e.g. 'lovelace' for the default overview, or a custom path like 'sam-energy'.",
			inputSchema: {
				url_path: z
					.string()
					.describe(
						"Dashboard url_path (from ha_list_dashboards). Omit or use 'lovelace' for the default overview."
					)
					.optional()
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ url_path }) =>
			runTool(ctx.logger, "ha_get_dashboard", async () => {
				const command: Record<string, unknown> = { type: "lovelace/config" };
				if (url_path !== undefined && url_path !== "") {
					command.url_path = url_path;
				}
				const config = await lovelaceCommand<Record<string, unknown>>(ctx, command);
				return jsonResult({ url_path: url_path ?? "lovelace", revision: revisionOf(config), config });
			})
	);

	server.registerTool(
		"ha_save_dashboard",
		{
			title: "Save Lovelace dashboard config",
			description:
				"Save (create or replace) the Lovelace configuration for a dashboard. 'config' is the dashboard body (title, views, …). The reply carries best_practice warnings (entities that do not exist, templates in cards that do not render them, …); they never block the save, and check_only: true returns them without saving. Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: {
				url_path: z
					.string()
					.describe("Dashboard url_path to save (must already exist, or create it first with ha_create_dashboard)."),
				config: z
					.record(z.string(), z.unknown())
					.describe("Lovelace dashboard configuration object (title, views, cards, …)."),
				check_only: z
					.boolean()
					.optional()
					.describe("Only run the best-practice check and return its warnings; save nothing (needs no write access)."),
				if_revision: ifRevisionSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ url_path, config, check_only, if_revision }) =>
			runTool(ctx.logger, "ha_save_dashboard", async () => {
				if (check_only) {
					return jsonResult({ saved: false, url_path, ...(await bestPracticeReply(ctx, "dashboard", config, false)) });
				}
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(decision.reason);
				}
				const changed = await changedSince(if_revision, "ha_get_dashboard", () =>
					lovelaceCommand(ctx, { type: "lovelace/config", url_path })
				);
				if (changed) return changed;
				await lovelaceCommand(ctx, {
					type: "lovelace/config/save",
					url_path,
					config
				});
				return jsonResult({
					saved: true,
					url_path,
					hint: `Verify with ha_get_dashboard on '${url_path}', and see how it looks with ha_dashboard_screenshot (dashboard '${url_path}').`,
					...(await bestPracticeReply(ctx, "dashboard", config, true))
				});
			})
	);

	server.registerTool(
		"ha_create_dashboard",
		{
			title: "Create Lovelace dashboard",
			description:
				"Register a new storage-mode Lovelace dashboard. After creating, call ha_save_dashboard to set its views/cards. Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: {
				url_path: z.string().describe("URL path slug for the new dashboard (e.g. 'sam-energy')."),
				title: z.string().describe("Sidebar title for the dashboard."),
				show_in_sidebar: z
					.boolean()
					.optional()
					.describe("Show in the sidebar (default true)."),
				icon: z.string().optional().describe("MDI icon for the sidebar (e.g. 'mdi:home')."),
				require_admin: z
					.boolean()
					.optional()
					.describe("Restrict dashboard to admin users (default false)."),
				allow_single_word: z
					.boolean()
					.optional()
					.describe("Allow a url_path without a hyphen (default false).")
			},
			annotations: { readOnlyHint: false, openWorldHint: true }
		},
		async ({ url_path, title, show_in_sidebar, icon, require_admin, allow_single_word }) =>
			runTool(ctx.logger, "ha_create_dashboard", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(decision.reason);
				}
				const body: Record<string, unknown> = {
					type: "lovelace/dashboards/create",
					url_path,
					title,
					mode: "storage",
					show_in_sidebar: show_in_sidebar ?? true,
					require_admin: require_admin ?? false
				};
				if (icon) {
					body.icon = icon;
				}
				if (allow_single_word) {
					body.allow_single_word = true;
				}
				const created = await lovelaceCommand<Record<string, unknown>>(ctx, body);
				return jsonResult({
					created: true,
					url_path,
					dashboard: created,
					hint: "Call ha_save_dashboard next to set views and cards."
				});
			})
	);

	server.registerTool(
		"ha_update_dashboard",
		{
			title: "Update a dashboard's title, icon or sidebar setting",
			description:
				"Change an existing storage-mode dashboard's title, icon, show_in_sidebar or require_admin, " +
				"keeping its views and cards. Name it by dashboard_id or url_path (both from ha_list_dashboards); " +
				"only the fields given change. icon: null removes the icon. Its content is ha_save_dashboard's job. " +
				"Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: {
				dashboard_id: z.string().optional().describe("Dashboard id (from ha_list_dashboards)."),
				url_path: z
					.string()
					.optional()
					.describe("Or its url_path, e.g. 'sam-energy'; looked up to find the id."),
				title: z.string().optional().describe("New sidebar title."),
				icon: z
					.string()
					.nullable()
					.optional()
					.describe("New MDI icon (e.g. 'mdi:home'), or null to remove it."),
				show_in_sidebar: z.boolean().optional().describe("Show in the sidebar."),
				require_admin: z.boolean().optional().describe("Restrict to admin users.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
		},
		async ({ dashboard_id, url_path, title, icon, show_in_sidebar, require_admin }) =>
			runTool(ctx.logger, "ha_update_dashboard", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(decision.reason);
				}
				// Home Assistant's update fields have no defaults (unlike person/update), so
				// sending only the fields given leaves the rest exactly as they were.
				const fields: Record<string, unknown> = {};
				if (title !== undefined) fields.title = title;
				if (icon !== undefined) fields.icon = icon;
				if (show_in_sidebar !== undefined) fields.show_in_sidebar = show_in_sidebar;
				if (require_admin !== undefined) fields.require_admin = require_admin;
				if (Object.keys(fields).length === 0) {
					return errorResult("Give at least one of title, icon, show_in_sidebar or require_admin.");
				}
				let id = dashboard_id;
				if (!id) {
					if (!url_path) {
						return errorResult("Name the dashboard: dashboard_id or url_path (from ha_list_dashboards).");
					}
					const rows = await lovelaceCommand<unknown[]>(ctx, { type: "lovelace/dashboards/list" });
					const match = (Array.isArray(rows) ? rows : []).find(
						(row) => (row as { url_path?: unknown }).url_path === url_path
					) as { id?: unknown } | undefined;
					if (!match || typeof match.id !== "string") {
						return errorResult(
							url_path === "lovelace"
								? "The default Overview dashboard has no id and cannot be renamed here; it is not a storage dashboard."
								: `No storage dashboard has the url_path '${url_path}'. ha_list_dashboards lists them; YAML dashboards can't be changed at runtime.`
						);
					}
					id = match.id;
				}
				const updated = await lovelaceCommand<Record<string, unknown>>(ctx, {
					type: "lovelace/dashboards/update",
					dashboard_id: id,
					...fields
				});
				return jsonResult({
					updated: true,
					dashboard_id: id,
					dashboard: updated,
					hint: "Takes effect at once; its views and cards are untouched. Reload the browser to see a sidebar change."
				});
			})
	);

	server.registerTool(
		"ha_delete_dashboard",
		{
			title: "Delete Lovelace dashboard",
			description:
				"Delete a storage-mode Lovelace dashboard by its id (from ha_list_dashboards or ha_create_dashboard). Its views and cards go with it. To change a dashboard's title, icon, sidebar or admin setting, use ha_update_dashboard instead: deleting and recreating loses the cards. Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: {
				dashboard_id: z.string().describe("Dashboard id to delete (not url_path).")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ dashboard_id }) =>
			runTool(ctx.logger, "ha_delete_dashboard", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(decision.reason);
				}
				await lovelaceCommand(ctx, {
					type: "lovelace/dashboards/delete",
					dashboard_id
				});
				return jsonResult({ deleted: true, dashboard_id });
			})
	);
}
