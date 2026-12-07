import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HaWsClient } from "../ha/wsClient.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";

/**
 * How a home is organised beyond areas: categories, labels and floors, and
 * areas themselves.
 *
 * An agent asked to "categorise my automations" could neither see nor make a
 * category, nor put an automation in one (Dec 2026): ha_update_entity set the
 * name, area and icon only. Labels were the same — ha_update_device took label
 * ids, but nothing listed or created a label. Floors and areas could be read,
 * never made. These are the UI's Settings → Areas, labels & zones pages and
 * the category menus on the automation, script, scene and helper lists.
 */

/** The four lists in the UI that have categories, and what they hold. */
export const CATEGORY_SCOPES = ["automation", "script", "scene", "helpers"] as const;

/** Helper domains whose list (Settings → Helpers) uses the "helpers" category scope. */
const HELPER_DOMAINS = new Set([
	"input_boolean",
	"input_button",
	"input_datetime",
	"input_number",
	"input_select",
	"input_text",
	"counter",
	"timer",
	"schedule"
]);

/** The category scope an entity's list uses, when it can be told from the domain alone. */
export function categoryScopeFor(entityId: string): string | undefined {
	const domain = entityId.split(".")[0] ?? "";
	if (domain === "automation" || domain === "script" || domain === "scene") return domain;
	if (HELPER_DOMAINS.has(domain)) return "helpers";
	return undefined;
}

interface HaCategory {
	category_id: string;
	name: string;
	icon?: string | null;
}

interface HaLabel {
	label_id: string;
	name: string;
	color?: string | null;
	icon?: string | null;
	description?: string | null;
}

interface HaFloor {
	floor_id: string;
	name: string;
	level?: number | null;
	icon?: string | null;
	aliases?: string[];
}

export async function listCategories(ws: HaWsClient, scope: string): Promise<HaCategory[]> {
	return (await ws.sendCommand<HaCategory[]>({ type: "config/category_registry/list", scope })) ?? [];
}

export async function listLabels(ws: HaWsClient): Promise<HaLabel[]> {
	return (await ws.sendCommand<HaLabel[]>({ type: "config/label_registry/list" })) ?? [];
}

async function listFloors(ws: HaWsClient): Promise<HaFloor[]> {
	return (await ws.sendCommand<HaFloor[]>({ type: "config/floor_registry/list" })) ?? [];
}

/** Find one row by id, then by name (case-insensitive): agents pass whichever they saw. */
function findByIdOrName<T extends { name: string }>(rows: T[], idKey: keyof T, ref: string): T | undefined {
	const wanted = ref.trim().toLowerCase();
	return (
		rows.find((row) => String(row[idKey]) === ref) ??
		rows.find((row) => String(row[idKey]).toLowerCase() === wanted) ??
		rows.find((row) => row.name.trim().toLowerCase() === wanted)
	);
}

/** The category id for a name or id, or an error naming the ones that exist. */
export async function resolveCategoryId(
	ws: HaWsClient,
	scope: string,
	ref: string
): Promise<{ id: string } | { error: string }> {
	const categories = await listCategories(ws, scope);
	const hit = findByIdOrName(categories, "category_id", ref);
	if (hit) return { id: hit.category_id };
	const known = categories.map((c) => `'${c.name}'`).join(", ") || "none yet";
	return {
		error:
			`No ${scope} category is called '${ref}' (there are: ${known}). Make it first with ` +
			`ha_set_category scope='${scope}' name='${ref}'.`
	};
}

/** Label ids for names or ids, or an error naming the ones that do not exist. */
export async function resolveLabelIds(ws: HaWsClient, refs: string[]): Promise<{ ids: string[] } | { error: string }> {
	if (refs.length === 0) return { ids: [] };
	const labels = await listLabels(ws);
	const ids: string[] = [];
	const missing: string[] = [];
	for (const ref of refs) {
		const hit = findByIdOrName(labels, "label_id", ref);
		if (hit) ids.push(hit.label_id);
		else missing.push(ref);
	}
	if (missing.length > 0) {
		const known = labels.map((l) => `'${l.name}'`).join(", ") || "none yet";
		return {
			error:
				`No label is called ${missing.map((m) => `'${m}'`).join(", ")} (there are: ${known}). ` +
				"Make it first with ha_set_label."
		};
	}
	return { ids: [...new Set(ids)] };
}

/**
 * Category and label lookups for many entities at once: each list is read
 * once, not once per entity. ha_update_entities resolves up to 200 entities
 * against the same few categories, and every read is a broker round trip.
 */
export interface OrganisationResolver {
	categoryId(scope: string, ref: string): Promise<{ id: string } | { error: string }>;
	labelIds(refs: string[]): Promise<{ ids: string[] } | { error: string }>;
}

export function createOrganisationResolver(ws: HaWsClient): OrganisationResolver {
	const categories = new Map<string, Promise<HaCategory[]>>();
	let labels: Promise<HaLabel[]> | undefined;
	const cachedWs = {
		...ws,
		sendCommand: <T>(command: Record<string, unknown>): Promise<T> => {
			if (command.type === "config/category_registry/list") {
				const scope = String(command.scope);
				if (!categories.has(scope)) categories.set(scope, listCategories(ws, scope));
				return categories.get(scope) as unknown as Promise<T>;
			}
			if (command.type === "config/label_registry/list") {
				labels ??= listLabels(ws);
				return labels as unknown as Promise<T>;
			}
			return ws.sendCommand<T>(command);
		}
	} as HaWsClient;
	return {
		categoryId: (scope, ref) => resolveCategoryId(cachedWs, scope, ref),
		labelIds: (refs) => resolveLabelIds(cachedWs, refs)
	};
}

function refuse(ctx: ToolContext) {
	const decision = evaluateConfigWrite(ctx.instances.currentSafety());
	return decision.allowed ? null : errorResult(`Refused: ${decision.reason}`);
}

/** Copy the fields the caller gave (not undefined) into a command. */
function given(command: Record<string, unknown>, fields: Record<string, unknown>): Record<string, unknown> {
	for (const [key, value] of Object.entries(fields)) {
		if (value !== undefined) command[key] = value;
	}
	return command;
}

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const READ = { readOnlyHint: true, openWorldHint: true } as const;
const NEEDS = "Requires HA_ALLOW_CONFIG_WRITE (ha:config).";

const scopeSchema = z
	.enum(CATEGORY_SCOPES)
	.describe("Which list the category belongs to: automation, script, scene or helpers.");

export function registerOrganisationTools(server: McpServer, ctx: ToolContext): void {
	// --- Categories ---------------------------------------------------------

	server.registerTool(
		"ha_list_categories",
		{
			title: "List categories",
			description:
				"List the categories that group the automation, script, scene and helper lists in the UI. Each " +
				"list has its own categories (its scope). With no scope, lists all four. Put an automation (or " +
				"script, scene, helper) in one with ha_update_entity category=…; ha_list_automations shows " +
				"which category each automation is in.",
			inputSchema: { scope: scopeSchema.optional() },
			annotations: READ
		},
		async ({ scope }) =>
			runTool(ctx.logger, "ha_list_categories", async () => {
				const scopes = scope ? [scope] : [...CATEGORY_SCOPES];
				const lists = await Promise.all(scopes.map((s) => listCategories(ctx.ws, s)));
				const categories = Object.fromEntries(
					scopes.map((s, i) => [
						s,
						(lists[i] ?? []).map((c) => ({ category_id: c.category_id, name: c.name, icon: c.icon ?? null }))
					])
				);
				return jsonResult({ categories });
			})
	);

	server.registerTool(
		"ha_set_category",
		{
			title: "Create or change a category",
			description:
				"Create a category for the automation, script, scene or helper list, or rename it / change its " +
				"icon when category_id is given. Creating returns the new category_id; ha_update_entity also " +
				`accepts the category's name. ${NEEDS}`,
			inputSchema: {
				scope: scopeSchema,
				category_id: z.string().min(1).optional().describe("The category to change; omit to create one."),
				name: z.string().min(1).optional().describe("Its name. Needed to create one."),
				icon: z.string().nullable().optional().describe("e.g. 'mdi:lightbulb'; null removes it.")
			},
			annotations: WRITE
		},
		async ({ scope, category_id, name, icon }) =>
			runTool(ctx.logger, "ha_set_category", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				if (!category_id) {
					if (!name) return errorResult("Pass name to create a category.");
					const existing = findByIdOrName(await listCategories(ctx.ws, scope), "category_id", name);
					if (existing) {
						return jsonResult({ created: false, already_exists: true, scope, category: existing });
					}
					const result = await ctx.ws.sendCommand(given({ type: "config/category_registry/create", scope, name }, { icon }));
					return jsonResult({ created: true, scope, category: result });
				}
				if (name === undefined && icon === undefined) return errorResult("Nothing to change: pass name or icon.");
				const result = await ctx.ws.sendCommand(
					given({ type: "config/category_registry/update", scope, category_id }, { name, icon })
				);
				return jsonResult({ updated: true, scope, category: result });
			})
	);

	server.registerTool(
		"ha_delete_category",
		{
			title: "Delete a category",
			description:
				"Delete a category. What was in it stays, just uncategorised. Takes the category_id or the name. " +
				NEEDS,
			inputSchema: {
				scope: scopeSchema,
				category: z.string().min(1).describe("category_id or name (ha_list_categories).")
			},
			annotations: DELETE
		},
		async ({ scope, category }) =>
			runTool(ctx.logger, "ha_delete_category", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const resolved = await resolveCategoryId(ctx.ws, scope, category);
				if ("error" in resolved) return errorResult(resolved.error);
				await ctx.ws.sendCommand({ type: "config/category_registry/delete", scope, category_id: resolved.id });
				return jsonResult({ deleted: true, scope, category_id: resolved.id });
			})
	);

	// --- Labels -------------------------------------------------------------

	server.registerTool(
		"ha_list_labels",
		{
			title: "List labels",
			description:
				"List labels: tags that can go on entities, devices, areas, automations, scripts and helpers, " +
				"across rooms and categories (e.g. 'Night mode', 'Battery'). Service calls can target a label " +
				"(target.label_id). Set them with ha_update_entity / ha_update_device / ha_set_area labels=….",
			inputSchema: {},
			annotations: READ
		},
		async () =>
			runTool(ctx.logger, "ha_list_labels", async () => {
				const labels = await listLabels(ctx.ws);
				return jsonResult({
					count: labels.length,
					labels: labels.map((l) => ({
						label_id: l.label_id,
						name: l.name,
						color: l.color ?? null,
						icon: l.icon ?? null,
						description: l.description ?? null
					}))
				});
			})
	);

	server.registerTool(
		"ha_set_label",
		{
			title: "Create or change a label",
			description:
				"Create a label, or change one when label_id is given (name, colour, icon, description). " +
				`Creating returns the new label_id; the tools that set labels also accept its name. ${NEEDS}`,
			inputSchema: {
				label_id: z.string().min(1).optional().describe("The label to change; omit to create one."),
				name: z.string().min(1).optional().describe("Its name. Needed to create one."),
				color: z
					.string()
					.nullable()
					.optional()
					.describe("A theme colour ('red', 'amber', 'light-blue', 'grey', …) or '#rrggbb'; null removes it."),
				icon: z.string().nullable().optional().describe("e.g. 'mdi:weather-night'; null removes it."),
				description: z.string().nullable().optional().describe("What the label is for; null removes it.")
			},
			annotations: WRITE
		},
		async ({ label_id, name, color, icon, description }) =>
			runTool(ctx.logger, "ha_set_label", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const fields = { color, icon, description };
				if (!label_id) {
					if (!name) return errorResult("Pass name to create a label.");
					const existing = findByIdOrName(await listLabels(ctx.ws), "label_id", name);
					if (existing) return jsonResult({ created: false, already_exists: true, label: existing });
					const result = await ctx.ws.sendCommand(given({ type: "config/label_registry/create", name }, fields));
					return jsonResult({ created: true, label: result });
				}
				const command = given({ type: "config/label_registry/update", label_id }, { name, ...fields });
				if (Object.keys(command).length === 2) {
					return errorResult("Nothing to change: pass name, color, icon or description.");
				}
				return jsonResult({ updated: true, label: await ctx.ws.sendCommand(command) });
			})
	);

	server.registerTool(
		"ha_delete_label",
		{
			title: "Delete a label",
			description:
				"Delete a label; it comes off everything that had it. A service call or automation that targets " +
				`it (target.label_id) then targets nothing, so check those first. Takes the label_id or name. ${NEEDS}`,
			inputSchema: { label: z.string().min(1).describe("label_id or name (ha_list_labels).") },
			annotations: DELETE
		},
		async ({ label }) =>
			runTool(ctx.logger, "ha_delete_label", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const resolved = await resolveLabelIds(ctx.ws, [label]);
				if ("error" in resolved) return errorResult(resolved.error);
				const label_id = resolved.ids[0];
				await ctx.ws.sendCommand({ type: "config/label_registry/delete", label_id });
				return jsonResult({ deleted: true, label_id });
			})
	);

	// --- Floors -------------------------------------------------------------

	server.registerTool(
		"ha_set_floor",
		{
			title: "Create or change a floor",
			description:
				"Create a floor (a storey that areas sit on), or change one when floor_id is given. level orders " +
				"them (0 ground, -1 basement, 1 first floor). Floors are listed by ha_list_areas; put an area on " +
				`one with ha_set_area floor_id=…. ${NEEDS}`,
			inputSchema: {
				floor_id: z.string().min(1).optional().describe("The floor to change; omit to create one."),
				name: z.string().min(1).optional().describe("Its name. Needed to create one."),
				level: z.number().int().nullable().optional().describe("Storey number; null removes it."),
				icon: z.string().nullable().optional().describe("e.g. 'mdi:home-floor-1'; null removes it."),
				aliases: z.array(z.string()).optional().describe("Other names Assist knows it by; replaces the list.")
			},
			annotations: WRITE
		},
		async ({ floor_id, name, level, icon, aliases }) =>
			runTool(ctx.logger, "ha_set_floor", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const fields = { level, icon, aliases };
				if (!floor_id) {
					if (!name) return errorResult("Pass name to create a floor.");
					const existing = findByIdOrName(await listFloors(ctx.ws), "floor_id", name);
					if (existing) return jsonResult({ created: false, already_exists: true, floor: existing });
					const result = await ctx.ws.sendCommand(given({ type: "config/floor_registry/create", name }, fields));
					return jsonResult({ created: true, floor: result });
				}
				const command = given({ type: "config/floor_registry/update", floor_id }, { name, ...fields });
				if (Object.keys(command).length === 2) {
					return errorResult("Nothing to change: pass name, level, icon or aliases.");
				}
				return jsonResult({ updated: true, floor: await ctx.ws.sendCommand(command) });
			})
	);

	server.registerTool(
		"ha_delete_floor",
		{
			title: "Delete a floor",
			description: `Delete a floor. Its areas stay, on no floor. ${NEEDS}`,
			inputSchema: { floor_id: z.string().min(1).describe("floor_id (ha_list_areas).") },
			annotations: DELETE
		},
		async ({ floor_id }) =>
			runTool(ctx.logger, "ha_delete_floor", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				await ctx.ws.sendCommand({ type: "config/floor_registry/delete", floor_id });
				return jsonResult({ deleted: true, floor_id });
			})
	);

	// --- Areas --------------------------------------------------------------

	server.registerTool(
		"ha_set_area",
		{
			title: "Create or change an area",
			description:
				"Create an area (a room), or change one when area_id is given: name, floor, icon, Assist aliases, " +
				"labels, and the sensors the area card shows as its temperature and humidity. Move devices and " +
				`entities into it with ha_update_device / ha_update_entity area_id=…. ${NEEDS}`,
			inputSchema: {
				area_id: z.string().min(1).optional().describe("The area to change; omit to create one."),
				name: z.string().min(1).optional().describe("Its name. Needed to create one."),
				floor_id: z.string().nullable().optional().describe("Floor id (ha_list_areas); null takes it off its floor."),
				icon: z.string().nullable().optional().describe("e.g. 'mdi:sofa'; null removes it."),
				aliases: z.array(z.string()).optional().describe("Other names Assist knows it by; replaces the list."),
				labels: z.array(z.string()).optional().describe("Label ids or names; replaces the area's labels."),
				temperature_entity_id: z.string().nullable().optional().describe("The area's temperature sensor; null clears it."),
				humidity_entity_id: z.string().nullable().optional().describe("The area's humidity sensor; null clears it.")
			},
			annotations: WRITE
		},
		async ({ area_id, name, floor_id, icon, aliases, labels, temperature_entity_id, humidity_entity_id }) =>
			runTool(ctx.logger, "ha_set_area", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				let labelIds: string[] | undefined;
				if (labels !== undefined) {
					const resolved = await resolveLabelIds(ctx.ws, labels);
					if ("error" in resolved) return errorResult(resolved.error);
					labelIds = resolved.ids;
				}
				const fields = { icon, aliases, labels: labelIds, temperature_entity_id, humidity_entity_id };
				if (!area_id) {
					if (!name) return errorResult("Pass name to create an area.");
					const existing = findByIdOrName(await ctx.ws.listAreas(), "area_id", name);
					if (existing) {
						return jsonResult({
							created: false,
							already_exists: true,
							area: existing,
							note: "Change it by passing its area_id."
						});
					}
					// create takes floor_id as a string only; null means "no floor", which is the default.
					const command = given({ type: "config/area_registry/create", name }, { ...fields, floor_id: floor_id ?? undefined });
					if (command.icon === null) delete command.icon;
					return jsonResult({ created: true, area: await ctx.ws.sendCommand(command) });
				}
				const command = given({ type: "config/area_registry/update", area_id }, { name, floor_id, ...fields });
				if (Object.keys(command).length === 2) {
					return errorResult(
						"Nothing to change: pass name, floor_id, icon, aliases, labels, temperature_entity_id or humidity_entity_id."
					);
				}
				return jsonResult({ updated: true, area: await ctx.ws.sendCommand(command) });
			})
	);

	server.registerTool(
		"ha_delete_area",
		{
			title: "Delete an area",
			description:
				"Delete an area. Its devices and entities stay, in no area. A service call or automation that " +
				`targets the area (target.area_id) then targets nothing, so check those first. ${NEEDS}`,
			inputSchema: { area_id: z.string().min(1).describe("area_id (ha_list_areas).") },
			annotations: DELETE
		},
		async ({ area_id }) =>
			runTool(ctx.logger, "ha_delete_area", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				await ctx.ws.sendCommand({ type: "config/area_registry/delete", area_id });
				return jsonResult({ deleted: true, area_id });
			})
	);
}
