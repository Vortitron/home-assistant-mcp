import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import {
	CATEGORY_SCOPES,
	categoryScopeFor,
	createOrganisationResolver,
	resolveLabelIds,
	type OrganisationResolver
} from "./organisation.js";

/**
 * Changing the entity registry, and asking a Matter device to describe
 * itself again.
 *
 * The registry was read-only here, so orphaned entities (an automation
 * deleted from YAML, a device long gone) could not be cleaned up, and an
 * entity could not be renamed, moved or disabled, short of the owner
 * clicking through the UI. Matter re-interview is the device page's
 * "Re-interview" button: after a firmware update a device can report new or
 * changed endpoints (a button that went silent) that Home Assistant only
 * learns about when it asks again.
 */

const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;

function refuse(ctx: ToolContext) {
	const decision = evaluateConfigWrite(ctx.instances.currentSafety());
	return decision.allowed ? null : errorResult(`Refused: ${decision.reason}`);
}

const MAX_BULK = 200;
// Each update is one broker round trip on a hosted home; a few at a time keeps
// a 200-entity call well inside a client's tool timeout without flooding it.
const BULK_CONCURRENCY = 4;

/** What ha_update_entity and ha_update_entities both accept for one entity. */
interface EntityChanges {
	name?: string | null;
	new_entity_id?: string;
	area_id?: string | null;
	icon?: string | null;
	category?: string | null;
	category_scope?: (typeof CATEGORY_SCOPES)[number];
	labels?: string[];
	add_labels?: string[];
	remove_labels?: string[];
	aliases?: string[];
	device_class?: string | null;
	options?: Record<string, unknown>;
	options_domain?: string;
	disabled?: boolean;
	hidden?: boolean;
}

interface CurrentEntry {
	labels?: string[];
	options?: Record<string, Record<string, unknown> | null>;
}

const BULK_FIELDS = {
	area_id: z.string().nullable().optional().describe("Area id from ha_list_areas; null removes it."),
	icon: z.string().nullable().optional().describe("e.g. 'mdi:radiator'; null resets it."),
	category: z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe("Category name or id; null takes it out of its category."),
	category_scope: z
		.enum(CATEGORY_SCOPES)
		.optional()
		.describe(
			"Which list's categories: worked out for automation, script, scene and input_*/counter/timer/" +
				"schedule; pass 'helpers' for other helpers (template, group, utility_meter …)."
		),
	labels: z.array(z.string()).optional().describe("Label names or ids; replaces all its labels."),
	add_labels: z.array(z.string()).optional().describe("Label names or ids to add, keeping the rest."),
	remove_labels: z.array(z.string()).optional().describe("Label names or ids to take off."),
	disabled: z.boolean().optional().describe("true disables it (by the user); false enables it again."),
	hidden: z.boolean().optional().describe("true hides it (by the user); false shows it again.")
};

/**
 * The entity_registry/update command for one entity, or why not. ``current``
 * is what the entity has now, needed for add/remove labels and options.
 */
async function buildEntityUpdate(
	resolver: OrganisationResolver,
	entity_id: string,
	changes: EntityChanges,
	current: CurrentEntry | undefined
): Promise<{ command: Record<string, unknown> } | { error: string }> {
	if (changes.labels !== undefined && (changes.add_labels !== undefined || changes.remove_labels !== undefined)) {
		return { error: "Pass labels (to replace them all) or add_labels/remove_labels, not both." };
	}
	const command: Record<string, unknown> = { type: "config/entity_registry/update", entity_id };
	if (changes.name !== undefined) command.name = changes.name;
	if (changes.new_entity_id !== undefined) command.new_entity_id = changes.new_entity_id;
	if (changes.area_id !== undefined) command.area_id = changes.area_id;
	if (changes.icon !== undefined) command.icon = changes.icon;
	if (changes.aliases !== undefined) command.aliases = changes.aliases;
	if (changes.device_class !== undefined) command.device_class = changes.device_class;
	if (changes.disabled !== undefined) command.disabled_by = changes.disabled ? "user" : null;
	if (changes.hidden !== undefined) command.hidden_by = changes.hidden ? "user" : null;

	if (changes.category !== undefined) {
		const scope = changes.category_scope ?? categoryScopeFor(entity_id);
		if (!scope) {
			return {
				error:
					`Pass category_scope: ${entity_id.split(".")[0]} entities have no category list of their own. ` +
					"Use 'helpers' if it is a helper (Settings → Helpers); other entities cannot be categorised, " +
					"so use labels for them."
			};
		}
		if (changes.category === null) {
			command.categories = { [scope]: null };
		} else {
			const resolved = await resolver.categoryId(scope, changes.category);
			if ("error" in resolved) return resolved;
			command.categories = { [scope]: resolved.id };
		}
	}

	if (changes.labels !== undefined) {
		const resolved = await resolver.labelIds(changes.labels);
		if ("error" in resolved) return resolved;
		command.labels = resolved.ids;
	} else if (changes.add_labels !== undefined || changes.remove_labels !== undefined) {
		const added = await resolver.labelIds(changes.add_labels ?? []);
		if ("error" in added) return added;
		const removed = await resolver.labelIds(changes.remove_labels ?? []);
		if ("error" in removed) return removed;
		const next = new Set([...(current?.labels ?? []), ...added.ids]);
		for (const id of removed.ids) next.delete(id);
		command.labels = [...next];
	}

	if (changes.options !== undefined) {
		const domain = changes.options_domain ?? entity_id.split(".")[0] ?? "";
		const merged: Record<string, unknown> = { ...(current?.options?.[domain] ?? {}) };
		for (const [key, value] of Object.entries(changes.options)) {
			if (value === null) delete merged[key];
			else merged[key] = value;
		}
		command.options_domain = domain;
		command.options = merged;
	}

	if (Object.keys(command).length === 2) {
		return {
			error:
				"Nothing to change: pass at least one of name, new_entity_id, area_id, icon, category, labels, " +
				"add_labels, remove_labels, aliases, device_class, options, disabled, hidden."
		};
	}
	return { command };
}

/**
 * What an update says back: the fields this tool sets, not the whole
 * registry entry. The full entry ran to about 1 KB (capabilities, ids,
 * timestamps, original_*), and an agent organising 131 automations paid that
 * 131 times (Dec 2026 feedback).
 */
function compactUpdateResult(result: { entity_entry?: Record<string, unknown> } & Record<string, unknown>) {
	const entry = result?.entity_entry ?? {};
	const keep = [
		"entity_id",
		"name",
		"area_id",
		"icon",
		"categories",
		"labels",
		"aliases",
		"device_class",
		"disabled_by",
		"hidden_by",
		"options"
	];
	const compact: Record<string, unknown> = { updated: true };
	for (const key of keep) if (key in entry) compact[key] = entry[key];
	if (result?.require_restart) compact.require_restart = true;
	if (result?.reload_delay !== undefined) compact.reload_delay = result.reload_delay;
	return compact;
}

export function registerRegistryEditTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_update_entity",
		{
			title: "Rename, move, categorise, label, disable or hide an entity",
			description:
				"Change an entity's registry entry: its display name, entity_id, area, icon, category, labels, " +
				"Assist aliases, 'Show as' device class, display options, or whether it is disabled or hidden. " +
				"Omit a field to leave it alone; pass null for name, area_id, icon, category or device_class to " +
				"clear it. category puts an automation, script, scene or helper in one of its list's categories " +
				"(by name or id; ha_list_categories, ha_set_category). labels replaces the labels; add_labels and " +
				"remove_labels change just those (names or ids; ha_list_labels, ha_set_label). options merges " +
				"into the entity's options for its domain, e.g. {display_precision: 1} or {unit_of_measurement: " +
				"'kWh'} on a sensor; null for a key removes it. Renaming the entity_id does not update " +
				"automations, scripts or dashboards that use the old one, so check those first. Disabling stops " +
				"the entity being created at all; hiding only keeps it off auto-generated dashboards. For many " +
				"entities at once (categorising every automation), use ha_update_entities. Requires " +
				"HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				entity_id: z.string().regex(ENTITY_ID).describe("The entity to change, e.g. 'sensor.kitchen_temp'."),
				name: z.string().nullable().optional().describe("Display name; null resets it to the integration's."),
				new_entity_id: z.string().regex(ENTITY_ID).optional().describe("A new entity_id in the same domain."),
				area_id: z.string().nullable().optional().describe("Area id from ha_list_areas; null removes it."),
				icon: z.string().nullable().optional().describe("e.g. 'mdi:radiator'; null resets it."),
				category: z
					.string()
					.min(1)
					.nullable()
					.optional()
					.describe("Category name or id; null takes it out of its category."),
				category_scope: z
					.enum(CATEGORY_SCOPES)
					.optional()
					.describe(
						"Which list's categories: worked out for automation, script, scene and input_*/counter/timer/" +
							"schedule; pass 'helpers' for other helpers (template, group, utility_meter …)."
					),
				labels: z.array(z.string()).optional().describe("Label names or ids; replaces all its labels."),
				add_labels: z.array(z.string()).optional().describe("Label names or ids to add, keeping the rest."),
				remove_labels: z.array(z.string()).optional().describe("Label names or ids to take off."),
				aliases: z.array(z.string()).optional().describe("Other names Assist knows it by; replaces the list."),
				device_class: z
					.string()
					.nullable()
					.optional()
					.describe("'Show as', e.g. 'door' or 'window' for a binary_sensor, 'outlet' for a switch; null resets it."),
				options: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Keys merged into the entity's options, e.g. {display_precision: 1}; null removes a key."),
				options_domain: z
					.string()
					.optional()
					.describe("Which options to change; default the entity's domain ('sensor' for a sensor)."),
				disabled: z.boolean().optional().describe("true disables it (by the user); false enables it again."),
				hidden: z.boolean().optional().describe("true hides it (by the user); false shows it again.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async (args) =>
			runTool(ctx.logger, "ha_update_entity", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const { entity_id } = args;
				if (args.new_entity_id && args.new_entity_id.split(".")[0] !== entity_id.split(".")[0]) {
					return errorResult("Refused: new_entity_id must stay in the same domain as entity_id.");
				}
				const resolver = createOrganisationResolver(ctx.ws);
				// add/remove and options are changes to what is there now, so read it first.
				const needsCurrent = args.add_labels !== undefined || args.remove_labels !== undefined || args.options !== undefined;
				const current = needsCurrent
					? await ctx.ws.sendCommand<CurrentEntry>({ type: "config/entity_registry/get", entity_id })
					: undefined;
				const built = await buildEntityUpdate(resolver, entity_id, args, current);
				if ("error" in built) return errorResult(built.error);
				const result = await ctx.ws.sendCommand<{ entity_entry?: Record<string, unknown> } & Record<string, unknown>>(
					built.command
				);
				return jsonResult(compactUpdateResult(result));
			})
	);

	server.registerTool(
		"ha_update_entities",
		{
			title: "Categorise, label, move or hide many entities at once",
			description:
				"The bulk form of ha_update_entity, for organising a home: one call instead of one per entity. " +
				"'updates' is a list of groups, each a set of entity_ids and the change to make to all of them: " +
				"category (name or id), labels / add_labels / remove_labels, area_id, icon, hidden or disabled. " +
				"E.g. [{entity_ids: [automation.a, automation.b], category: 'Lighting'}, {entity_ids: " +
				"[automation.c], category: 'Heating', add_labels: ['Winter']}]. Everything is checked before " +
				"anything is written: an unknown category or label, or an entity not in the registry, and nothing " +
				"changes. An entity may appear in only one group. At most 200 entities per call. Replies with " +
				"counts and any failures, not each entity. Renames, entity_id changes, aliases and options stay " +
				"with ha_update_entity. Requires HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				updates: z
					.array(
						z.object({
							entity_ids: z.array(z.string().regex(ENTITY_ID)).min(1).describe("The entities this change is for."),
							...BULK_FIELDS
						})
					)
					.min(1)
					.describe("Groups of entities and the change for each group.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ updates }) =>
			runTool(ctx.logger, "ha_update_entities", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const all = updates.flatMap((group) => group.entity_ids);
				if (all.length > MAX_BULK) {
					return errorResult(
						`Refused: ${all.length} entities in one call; the most is ${MAX_BULK}. Split it into several calls.`
					);
				}
				const seen = new Set<string>();
				const twice = new Set<string>();
				for (const id of all) (seen.has(id) ? twice : seen).add(id);
				if (twice.size > 0) {
					return errorResult(
						`Nothing changed: ${[...twice].join(", ")} appear${twice.size === 1 ? "s" : ""} in more than one group. ` +
							"Put each entity in one group, with everything it needs."
					);
				}
				// One registry read: it says which entities exist, and what labels each has now.
				const registry = new Map((await ctx.ws.listEntities()).map((entry) => [entry.entity_id, entry]));
				const missing = all.filter((id) => !registry.has(id));
				if (missing.length > 0) {
					return errorResult(
						`Nothing changed: not in the entity registry: ${missing.join(", ")}. An entity without a unique id ` +
							"(an automation in YAML with no 'id:', say) cannot be categorised or labelled; give it an id, or " +
							"leave it out."
					);
				}
				const resolver = createOrganisationResolver(ctx.ws);
				const commands: Record<string, unknown>[] = [];
				const problems: string[] = [];
				for (const group of updates) {
					const { entity_ids, ...fields } = group;
					for (const entity_id of entity_ids) {
						const entry = registry.get(entity_id);
						const built = await buildEntityUpdate(resolver, entity_id, fields, {
							labels: (entry?.labels as string[] | undefined) ?? []
						});
						if ("error" in built) problems.push(`${entity_id}: ${built.error}`);
						else commands.push(built.command);
					}
				}
				if (problems.length > 0) {
					// One unknown category fails every entity in its group the same way; say it once.
					const unique = [...new Set(problems.map((p) => p.replace(/^[^:]+: /, "")))];
					return errorResult(`Nothing changed: ${unique.join(" ")}`);
				}
				const failed: { entity_id: string; error: string }[] = [];
				let next = 0;
				const worker = async () => {
					while (next < commands.length) {
						const command = commands[next++]!;
						try {
							await ctx.ws.sendCommand(command);
						} catch (error) {
							failed.push({
								entity_id: String(command.entity_id),
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}
				};
				await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, commands.length) }, worker));
				const result: Record<string, unknown> = { updated: commands.length - failed.length, requested: commands.length };
				if (failed.length > 0) result.failed = failed;
				return failed.length > 0 && failed.length === commands.length
					? errorResult(`Every update failed: ${JSON.stringify(result)}`)
					: jsonResult(result);
			})
	);

	server.registerTool(
		"ha_update_device",
		{
			title: "Rename a device, move it to an area, or disable it",
			description:
				"Change a device's registry entry: its name (the one the owner sets, over the integration's), " +
				"its area, its labels (names or ids; labels replaces them, add_labels/remove_labels change just " +
				"those), or whether it is disabled. Entities that follow their device's area move with it; " +
				"an entity given its own area keeps it (ha_update_entity). Disabling a device disables all its " +
				"entities. Omit a field to leave it alone; pass null for name or area_id to clear it. Takes the " +
				"device id from ha_list_devices. Requires HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				device_id: z.string().min(1).describe("Home Assistant device id (ha_list_devices)."),
				name: z
					.string()
					.nullable()
					.optional()
					.describe("The owner's name for it (name_by_user); null goes back to the integration's name."),
				area_id: z.string().nullable().optional().describe("Area id from ha_list_areas; null removes it."),
				disabled: z.boolean().optional().describe("true disables it (by the user); false enables it again."),
				labels: z.array(z.string()).optional().describe("Label names or ids; replaces the device's labels."),
				add_labels: z.array(z.string()).optional().describe("Label names or ids to add, keeping the rest."),
				remove_labels: z.array(z.string()).optional().describe("Label names or ids to take off.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ device_id, name, area_id, disabled, labels, add_labels, remove_labels }) =>
			runTool(ctx.logger, "ha_update_device", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				if (labels !== undefined && (add_labels !== undefined || remove_labels !== undefined)) {
					return errorResult("Pass labels (to replace them all) or add_labels/remove_labels, not both.");
				}
				let labelIds: string[] | undefined;
				if (labels !== undefined) {
					const resolved = await resolveLabelIds(ctx.ws, labels);
					if ("error" in resolved) return errorResult(resolved.error);
					labelIds = resolved.ids;
				} else if (add_labels !== undefined || remove_labels !== undefined) {
					const added = await resolveLabelIds(ctx.ws, add_labels ?? []);
					if ("error" in added) return errorResult(added.error);
					const removed = await resolveLabelIds(ctx.ws, remove_labels ?? []);
					if ("error" in removed) return errorResult(removed.error);
					const device = (await ctx.ws.listDevices()).find((d) => d.id === device_id);
					if (!device) return errorResult(`No device has the id '${device_id}' (ha_list_devices).`);
					const next = new Set([...((device.labels as string[] | undefined) ?? []), ...added.ids]);
					for (const id of removed.ids) next.delete(id);
					labelIds = [...next];
				}
				const command: Record<string, unknown> = { type: "config/device_registry/update", device_id };
				if (name !== undefined) command.name_by_user = name;
				if (area_id !== undefined) command.area_id = area_id;
				if (disabled !== undefined) command.disabled_by = disabled ? "user" : null;
				if (labelIds !== undefined) command.labels = labelIds;
				if (Object.keys(command).length === 2) {
					return errorResult("Nothing to change: pass at least one of name, area_id, disabled, labels, add_labels, remove_labels.");
				}
				const result = await ctx.ws.sendCommand<Record<string, unknown>>(command);
				return jsonResult({ updated: true, device: result });
			})
	);

	server.registerTool(
		"ha_expose_entities",
		{
			title: "Choose what voice assistants can see",
			description:
				"Read or change which entities are exposed to voice assistants — the Voice assistants → Expose " +
				"page. With no entity_ids it lists every entity's exposure. With entity_ids and should_expose it " +
				"sets them for the given assistants: 'conversation' (Assist, and the Vome LLM API), " +
				"'cloud.alexa', 'cloud.google_assistant'. Exposing lets that assistant control the entity, so " +
				"keep locks, alarms and covers off unless the owner asks. Changing it requires " +
				"HA_ALLOW_CONFIG_WRITE (ha:config); listing needs only read.",
			inputSchema: {
				entity_ids: z.array(z.string().regex(ENTITY_ID)).optional().describe("Entities to change; omit to list."),
				should_expose: z.boolean().optional().describe("true exposes, false stops exposing. Needed with entity_ids."),
				assistants: z
					.array(z.string().min(1))
					.optional()
					.describe("Default ['conversation']."),
				exposed_only: z.boolean().optional().describe("When listing: only entities exposed to at least one assistant (default true).")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async ({ entity_ids, should_expose, assistants, exposed_only }) =>
			runTool(ctx.logger, "ha_expose_entities", async () => {
				if (!entity_ids || entity_ids.length === 0) {
					const listed = await ctx.ws.sendCommand<{ exposed_entities?: Record<string, Record<string, boolean>> }>({
						type: "homeassistant/expose_entity/list"
					});
					const all = listed?.exposed_entities ?? {};
					const only = exposed_only ?? true;
					const entries = Object.entries(all).filter(
						([, by]) => !only || Object.values(by ?? {}).some(Boolean)
					);
					return jsonResult({ count: entries.length, exposed_entities: Object.fromEntries(entries) });
				}
				if (should_expose === undefined) {
					return errorResult("Pass should_expose (true or false) with entity_ids.");
				}
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				const chosen = assistants && assistants.length > 0 ? assistants : ["conversation"];
				await ctx.ws.sendCommand({
					type: "homeassistant/expose_entity",
					assistants: chosen,
					entity_ids,
					should_expose
				});
				return jsonResult({ updated: true, assistants: chosen, entity_ids, should_expose });
			})
	);

	server.registerTool(
		"ha_remove_entity",
		{
			title: "Remove an entity from the registry",
			description:
				"Remove an entity's registry entry, for cleaning up orphans: an entity whose integration no " +
				"longer provides it (status 'unavailable' with restored: true), or one left behind by a " +
				"deleted device. An entity its integration still provides comes straight back, so disable it " +
				"with ha_update_entity instead. Requires HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				entity_id: z.string().regex(ENTITY_ID).describe("The entity to remove.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ entity_id }) =>
			runTool(ctx.logger, "ha_remove_entity", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				await ctx.ws.sendCommand({ type: "config/entity_registry/remove", entity_id });
				return jsonResult({ removed: true, entity_id });
			})
	);

	server.registerTool(
		"ha_matter_reinterview",
		{
			title: "Re-interview a Matter device",
			description:
				"Ask a Matter device to describe itself again — the device page's Re-interview button. Do this " +
				"after a firmware update, or when a button, endpoint or feature stopped appearing: Home " +
				"Assistant only learns about changed endpoints when it asks. A battery device may need waking " +
				"(press a button) first. Takes the Home Assistant device id from ha_list_devices. Requires " +
				"HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				device_id: z.string().min(1).describe("Home Assistant device id (ha_list_devices), not the Matter node id.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async ({ device_id }) =>
			runTool(ctx.logger, "ha_matter_reinterview", async () => {
				const refusal = refuse(ctx);
				if (refusal) return refusal;
				await ctx.ws.sendCommand({ type: "matter/interview_node", device_id });
				return jsonResult({
					reinterviewed: true,
					device_id,
					next: "Check the device's entities with ha_list_entities, or its log with ha_get_supervisor_log target='addon' addon_slug='core_matter_server'."
				});
			})
	);
}
