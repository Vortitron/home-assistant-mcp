import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateCodeInstall, evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE } from "./wsCommands.js";

/**
 * Dashboard resources: the JavaScript modules and stylesheets custom cards
 * load (lovelace/resources/*). Without them an agent could install a card's
 * files but not register it, so the card never appeared.
 *
 * A resource runs in the browser of everyone who opens Home Assistant, with
 * that person's login, so the reply always names the URL it registered.
 */

interface Resource {
	id: string;
	type: string;
	url: string;
}

const RESOURCE_TYPES = ["module", "js", "css"] as const;

export function registerDashboardResourceTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_dashboard_resources",
		{
			title: "List dashboard resources",
			description:
				"List the dashboard resources: the JavaScript modules and stylesheets custom cards load " +
				"(id, type, url). A card installed from the Marketplace or HACS usually adds its own.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_list_dashboard_resources", async () => {
				const rows = await ctx.rest.sendWsCommand<Resource[]>({ type: "lovelace/resources" });
				const resources = Array.isArray(rows) ? rows : [];
				return jsonResult({ count: resources.length, resources });
			})
	);

	server.registerTool(
		"ha_set_dashboard_resource",
		{
			title: "Add or change dashboard resource Through Vome it also needs the key's \"Install third-party code\" tick (ha:code), off by default: this puts someone else's code into the home, where it runs with more than any key has. The owner turns it on at vome.io (Account → API tokens); locally HA_ALLOW_CODE.",
			description:
				"Register a custom card's JavaScript module (type 'module', the usual) or a stylesheet " +
				"('css'), or change one by resource_id. Prefer a file already in the home ('/local/my-card.js' " +
				"for /config/www/my-card.js, or '/hacsfiles/…'): a resource runs in the browser of everyone " +
				"who opens Home Assistant, with their login. Refused when resources are kept in YAML " +
				"(lovelace: resource_mode: yaml). " +
				CONFIGURE_NOTE,
			inputSchema: {
				resource_id: z.string().optional().describe("Change this resource (id from ha_list_dashboard_resources); leave out to add one."),
				url: z.string().min(1).describe("Where the file is: '/local/my-card.js?v=2' or an https:// URL."),
				type: z.enum(RESOURCE_TYPES).optional().describe("'module' (default) for a card's JavaScript, 'css' for a stylesheet, 'js' for an old-style script.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ resource_id, url, type }) =>
			runTool(ctx.logger, "ha_set_dashboard_resource", async () => {
				const decision = evaluateCodeInstall(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (!url.startsWith("/") && !/^https?:\/\//i.test(url)) {
					return errorResult(`'${url}' is not a URL: give '/local/…' for a file in /config/www, or an http(s):// address.`);
				}
				if (url.startsWith("//")) {
					return errorResult(`'${url}' is another site without a scheme: write it as https://… so it is plain where it comes from.`);
				}
				const resType = type ?? "module";
				const command = resource_id
					? { type: "lovelace/resources/update", resource_id, res_type: resType, url }
					: { type: "lovelace/resources/create", res_type: resType, url };
				const result = await ctx.rest.sendWsCommand<Resource>(command);
				return jsonResult({
					saved: true,
					...(resource_id ? { updated: resource_id } : { created: true }),
					url,
					type: resType,
					resource: result,
					hint: "Browsers that already have Home Assistant open load it after a refresh. Add ?v=<n> to the URL when the file changes."
				});
			})
	);

	server.registerTool(
		"ha_delete_dashboard_resource",
		{
			title: "Remove dashboard resource",
			description:
				"Remove a dashboard resource by id (from ha_list_dashboard_resources). Cards that need it show " +
				"'Custom element doesn't exist' until it is added again. " +
				CONFIGURE_NOTE,
			inputSchema: {
				resource_id: z.string().min(1).describe("Resource id from ha_list_dashboard_resources.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ resource_id }) =>
			runTool(ctx.logger, "ha_delete_dashboard_resource", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				await ctx.rest.sendWsCommand({ type: "lovelace/resources/delete", resource_id });
				return jsonResult({ deleted: true, resource_id });
			})
	);
}
