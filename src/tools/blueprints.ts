import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE } from "./wsCommands.js";

/**
 * Blueprints: automation and script templates in /config/blueprints.
 *
 * Importing one is installing someone else's YAML into the home: it needs
 * ha:config, and the reply names the URL it came from. A blueprint cannot
 * run code, but an automation made from it does whatever its actions say,
 * so read its inputs and actions before using it.
 */

const DOMAINS = ["automation", "script"] as const;
type BlueprintDomain = (typeof DOMAINS)[number];

interface BlueprintMetadata {
	name?: string;
	description?: string;
	domain?: string;
	source_url?: string;
	author?: string;
	input?: Record<string, unknown>;
	[key: string]: unknown;
}

type BlueprintListing = Record<string, { metadata?: BlueprintMetadata; error?: unknown }>;

interface ImportReply {
	suggested_filename?: string;
	raw_data?: string;
	blueprint?: { metadata?: BlueprintMetadata };
	validation_errors?: string[] | null;
	exists?: boolean;
}

async function listDomain(ctx: ToolContext, domain: BlueprintDomain): Promise<BlueprintListing> {
	const reply = await ctx.rest.sendWsCommand<BlueprintListing>({ type: "blueprint/list", domain });
	return reply && typeof reply === "object" ? reply : {};
}

/** Input names, from a blueprint's inputs (sections nest theirs under `input`). */
function inputNames(input: Record<string, unknown> | undefined): string[] {
	const names: string[] = [];
	for (const [key, value] of Object.entries(input ?? {})) {
		const nested = value && typeof value === "object" ? (value as { input?: Record<string, unknown> }).input : undefined;
		if (nested && typeof nested === "object") {
			names.push(...inputNames(nested));
		} else {
			names.push(key);
		}
	}
	return names;
}

const domainSchema = z.enum(DOMAINS).describe("'automation' or 'script'.");
const pathSchema = z
	.string()
	.min(1)
	.describe("The blueprint's path under blueprints/<domain>/, as ha_list_blueprints gives it, e.g. 'homeassistant/motion_light.yaml'.");

export function registerBlueprintTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_blueprints",
		{
			title: "List blueprints",
			description:
				"List the automation and script blueprints in the home: path, name, description, where it " +
				"came from (source_url) and its input names. A blueprint that fails to load is listed with " +
				"its error.",
			inputSchema: { domain: domainSchema.optional() },
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ domain }) =>
			runTool(ctx.logger, "ha_list_blueprints", async () => {
				const rows = [];
				for (const d of domain ? [domain] : DOMAINS) {
					for (const [path, entry] of Object.entries(await listDomain(ctx, d))) {
						const meta = entry?.metadata ?? {};
						rows.push({
							domain: d,
							path,
							name: meta.name,
							description: meta.description,
							source_url: meta.source_url,
							inputs: inputNames(meta.input),
							...(entry?.error ? { error: entry.error } : {})
						});
					}
				}
				rows.sort((a, b) => `${a.domain}/${a.path}`.localeCompare(`${b.domain}/${b.path}`));
				return jsonResult({ count: rows.length, blueprints: rows });
			})
	);

	server.registerTool(
		"ha_get_blueprint",
		{
			title: "Get blueprint",
			description:
				"Get one blueprint's metadata with its inputs in full (selectors, defaults), the file it is in, " +
				"and which automations or scripts use it. The YAML itself is the file under /config: read it " +
				"with ha_read_config_file, which needs ha:files.",
			inputSchema: { domain: domainSchema, path: pathSchema },
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ domain, path }) =>
			runTool(ctx.logger, "ha_get_blueprint", async () => {
				const listing = await listDomain(ctx, domain);
				const entry = listing[path];
				if (!entry) {
					return errorResult(
						`No ${domain} blueprint at '${path}'. List them with ha_list_blueprints domain='${domain}'.`
					);
				}
				let usedBy: unknown;
				try {
					usedBy = await ctx.rest.sendWsCommand({
						type: "search/related",
						item_type: `${domain}_blueprint`,
						item_id: path
					});
				} catch {
					usedBy = undefined;
				}
				return jsonResult({
					domain,
					path,
					file: `blueprints/${domain}/${path}`,
					metadata: entry.metadata ?? {},
					...(entry.error ? { error: entry.error } : {}),
					...(usedBy !== undefined ? { used_by: usedBy } : {})
				});
			})
	);

	server.registerTool(
		"ha_import_blueprint",
		{
			title: "Import blueprint",
			description:
				"Import a blueprint from a URL (a GitHub file or gist, a Home Assistant community forum post, " +
				"or a raw YAML link) and save it under blueprints/<domain>/. This installs someone else's YAML " +
				"into the home: read its inputs and what it does first. Refused if one is already at that path " +
				"unless overwrite is true. " +
				CONFIGURE_NOTE,
			inputSchema: {
				url: z.string().url().describe("Where the blueprint is."),
				path: z
					.string()
					.optional()
					.describe("Save under this path instead of the one Home Assistant suggests, e.g. 'me/porch_light.yaml'."),
				overwrite: z.boolean().optional().describe("Replace a blueprint already at that path.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ url, path, overwrite }) =>
			runTool(ctx.logger, "ha_import_blueprint", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const fetched = await ctx.rest.sendWsCommand<ImportReply>({ type: "blueprint/import", url });
				const meta = fetched?.blueprint?.metadata ?? {};
				const errors = fetched?.validation_errors ?? [];
				if (errors.length > 0) {
					return errorResult(`Not saved: the blueprint from ${url} does not validate: ${errors.join("; ")}`);
				}
				const domain = meta.domain;
				if (domain !== "automation" && domain !== "script") {
					return errorResult(`Not saved: the blueprint from ${url} is for '${String(domain)}', not automation or script.`);
				}
				const asked = path ?? fetched?.suggested_filename;
				// Home Assistant adds .yaml when saving; use_blueprint needs it named.
				const savePath = asked && !asked.endsWith(".yaml") ? `${asked}.yaml` : asked;
				if (!savePath || typeof fetched?.raw_data !== "string") {
					return errorResult(`Not saved: Home Assistant did not return the blueprint's YAML from ${url}.`);
				}
				if (fetched.exists && !overwrite && !path) {
					return errorResult(
						`Not saved: a ${domain} blueprint is already at '${savePath}'. Pass overwrite=true to replace it, or a different path.`
					);
				}
				await ctx.rest.sendWsCommand({
					type: "blueprint/save",
					domain,
					path: savePath,
					yaml: fetched.raw_data,
					source_url: url,
					...(overwrite ? { allow_override: true } : {})
				});
				return jsonResult({
					imported: true,
					source_url: url,
					domain,
					path: savePath,
					name: meta.name,
					inputs: inputNames(meta.input),
					hint: `Use it from an automation or script with use_blueprint: { path: '${savePath}', input: { … } }.`
				});
			})
	);

	server.registerTool(
		"ha_delete_blueprint",
		{
			title: "Delete blueprint",
			description:
				"Delete a blueprint file. Home Assistant refuses while an automation or script still uses it; " +
				"ha_get_blueprint lists those. " +
				CONFIGURE_NOTE,
			inputSchema: { domain: domainSchema, path: pathSchema },
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ domain, path }) =>
			runTool(ctx.logger, "ha_delete_blueprint", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				await ctx.rest.sendWsCommand({ type: "blueprint/delete", domain, path });
				return jsonResult({ deleted: true, domain, path });
			})
	);
}
