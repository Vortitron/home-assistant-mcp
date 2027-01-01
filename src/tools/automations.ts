import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HaState } from "../ha/types.js";
import { HaApiError } from "../ha/restClient.js";
import { evaluateConfigWrite, evaluateDomainWrite } from "../safety.js";
import { errorResult, getFriendlyName, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { listCategories, listLabels } from "./organisation.js";
import { bestPracticeReply } from "../guidance/register.js";
import { changedSince, ifRevisionSchema, revisionOf } from "./revision.js";

const AUTOMATION_PREFIX = "automation.";

function automationIdOf(state: HaState): string | undefined {
	const id = state.attributes.id;
	return typeof id === "string" ? id : undefined;
}

/**
 * The automation an agent means, by entity_id or unique id, in either spelling.
 *
 * Home Assistant names an automation's entity after its alias, not its id, so
 * `automation.x` and the id `x` are often different automations or none. Agents
 * mix them up all the time: the bare entity name (`morning_lights` for
 * `automation.morning_lights`), or `automation.` plus the id. Each was read
 * strictly as written, so ha_get_trace answered "no stored traces, trigger it"
 * about an automation that had just run (6 of 9 live calls failed, 27 Nov to
 * 1 Dec 2026). So the spelling given is tried first, then the other one.
 */
export async function findAutomationState(
	ctx: ToolContext,
	reference: string
): Promise<HaState | undefined> {
	const states = await ctx.rest.getStates();
	const automations = states.filter((state) => state.entity_id.startsWith(AUTOMATION_PREFIX));
	const byEntity = (entityId: string) => automations.find((state) => state.entity_id === entityId);
	const byId = (id: string) => automations.find((state) => automationIdOf(state) === id);
	if (reference.startsWith(AUTOMATION_PREFIX)) {
		return byEntity(reference) ?? byId(reference.slice(AUTOMATION_PREFIX.length));
	}
	return byId(reference) ?? byEntity(`${AUTOMATION_PREFIX}${reference}`);
}

export async function resolveAutomationId(
	ctx: ToolContext,
	reference: string
): Promise<string | undefined> {
	const state = await findAutomationState(ctx, reference);
	if (state) {
		return automationIdOf(state);
	}
	// Not loaded right now (a config error, or saved a moment ago): a bare
	// reference may still be the id the config and trace APIs know.
	return reference.startsWith(AUTOMATION_PREFIX) ? undefined : reference;
}

/** Asked by id, found only by entity name: a different automation, so say whose id it has. */
function otherAutomationMessage(id: string, state: HaState, otherId: string): string {
	return (
		`no automation has the unique id '${id}'. ${state.entity_id} is a different one: its id is '${otherId}' ` +
		`(an automation's entity is named after its alias, not its id).`
	);
}

function isNotFound(error: unknown): boolean {
	return error instanceof HaApiError && error.status === 404;
}

/** `automation.x (id "…", alias "…")`, with whatever is known. */
function describeAutomation(reference: string, state: HaState | undefined, id?: string): string {
	const entityId = state?.entity_id ?? (reference.startsWith(AUTOMATION_PREFIX) ? reference : undefined);
	const alias = state ? getFriendlyName(state.attributes) : undefined;
	const bits = [
		id !== undefined && id !== entityId ? `id "${id}"` : undefined,
		alias ? `alias "${alias}"` : undefined
	].filter(Boolean);
	return `${entityId ?? `automation id "${id ?? reference}"`}${bits.length > 0 ? ` (${bits.join(", ")})` : ""}`;
}

/**
 * Why the automation editor's API has no config for an automation that
 * exists: it was written in YAML outside automations.yaml (a package, an
 * !include). The config API only serves automations.yaml, and a 404 from it
 * read as "no such automation" to an agent looking at the entity.
 */
export function notInEditorMessage(reference: string, state: HaState | undefined, id: string | undefined): string {
	return (
		`${describeAutomation(reference, state, id)} is not defined in the automation editor (automations.yaml); ` +
		`it comes from YAML — ${whereInYaml(state, id)}`
	);
}

/** Where a YAML automation probably lives, and how to find and change it. */
function whereInYaml(state: HaState | undefined, id: string | undefined): string {
	const search = [state ? getFriendlyName(state.attributes) : undefined, id].filter(Boolean).join('" or "');
	return (
		`most likely a package (often under packages/), configuration.yaml itself or another included file. Use ` +
		`ha_list_config_files / ha_read_config_file to find it${search ? ` (search for "${search}")` : " (search for its alias or id)"}. ` +
		`The editor tools cannot change it: edit that file (ha_edit_config_file), then reload automations.`
	);
}

/**
 * Each automation's category and label names, as the automation list shows
 * them, or undefined when the registries cannot be read (the list still
 * comes back without them).
 */
async function automationOrganisation(
	ctx: ToolContext
): Promise<((entityId: string) => { category: string | null; labels: string[] }) | undefined> {
	try {
		const [entries, categories, labels] = await Promise.all([
			ctx.ws.listEntities(),
			listCategories(ctx.ws, "automation"),
			listLabels(ctx.ws)
		]);
		const byEntity = new Map(entries.map((entry) => [entry.entity_id, entry]));
		const categoryName = new Map(categories.map((c) => [c.category_id, c.name]));
		const labelName = new Map(labels.map((l) => [l.label_id, l.name]));
		return (entityId) => {
			const entry = byEntity.get(entityId);
			const categoryId = (entry?.categories as Record<string, string> | undefined)?.automation;
			return {
				category: categoryId ? (categoryName.get(categoryId) ?? categoryId) : null,
				labels: ((entry?.labels as string[] | undefined) ?? []).map((id) => labelName.get(id) ?? id)
			};
		};
	} catch {
		return undefined;
	}
}

export function registerAutomationTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_automations",
		{
			title: "List automations",
			description:
				"List all automations with their entity_id, unique id (needed to read/edit config), on/off state, " +
				"last triggered time, and the category and labels they have in the automation list. Change those " +
				"with ha_update_entity category=… / labels=… (ha_list_categories, ha_list_labels).",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_list_automations", async () => {
				const states = await ctx.rest.getStates();
				const organised = await automationOrganisation(ctx);
				const rows = states
					.filter((state) => state.entity_id.startsWith(AUTOMATION_PREFIX))
					.map((state) => ({
						entity_id: state.entity_id,
						id: automationIdOf(state) ?? null,
						state: state.state,
						friendly_name: getFriendlyName(state.attributes) ?? null,
						last_triggered: state.attributes.last_triggered ?? null,
						...(organised ? organised(state.entity_id) : {})
					}));
				return jsonResult({ count: rows.length, automations: rows });
			})
	);

	server.registerTool(
		"ha_get_automation",
		{
			title: "Get automation config",
			description:
				"Get the full configuration (triggers, conditions, actions) of an automation made in the automation editor (automations.yaml). Accepts either the entity_id (automation.xxx) or the unique id. An automation written in a YAML package or another included file is not served by the editor's API; for one of those this says so and how to find its file.",
			inputSchema: {
				automation: z.string().describe("entity_id (automation.xxx) or unique id.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ automation }) =>
			runTool(ctx.logger, "ha_get_automation", async () => {
				let state: HaState | undefined;
				let id: string | undefined = automation;
				if (automation.startsWith(AUTOMATION_PREFIX)) {
					state = await findAutomationState(ctx, automation);
					if (!state) {
						return errorResult(`No automation matched '${automation}'. ha_list_automations lists them.`);
					}
					id = automationIdOf(state);
					if (!id) {
						// No `id:` at all: a YAML automation the editor could never open.
						return errorResult(
							`${describeAutomation(automation, state)} has no unique id: it is written in YAML without an ` +
								`'id:', so the automation editor cannot open it. It comes from YAML — ` +
								whereInYaml(state, undefined)
						);
					}
				}
				try {
					const config = await ctx.rest.getAutomationConfig(id);
					return jsonResult({ id, revision: revisionOf(config), config });
				} catch (error) {
					if (!isNotFound(error)) throw error;
					if (!state) {
						// Asked by unique id: find the entity, if there is one, to name it.
						state = await findAutomationState(ctx, id).catch(() => undefined);
						if (!state) {
							return errorResult(
								`No automation has the unique id '${id}' — neither in the automation editor nor among ` +
									`the running automations. ha_list_automations lists them with their ids.`
							);
						}
						const otherId = automationIdOf(state);
						if (otherId && otherId !== id) {
							return errorResult(otherAutomationMessage(id, state, otherId));
						}
					}
					return errorResult(notInEditorMessage(automation, state, id));
				}
			})
	);

	server.registerTool(
		"ha_set_automation",
		{
			title: "Create or update automation",
			description:
				"Create or update an automation by unique id. 'config' is the automation body (alias, triggers, conditions, actions, mode). Home Assistant reloads automations automatically after saving. " +
				"Through Vome the portal checks what it does: an automation whose actions reach a lock, alarm, cover, " +
				"valve or camera (by entity, device, area, a script it calls, or a scene) needs that device's tick on " +
				"the key as well as ha:config, and a templated action or target is refused while any of them is not " +
				"ticked. The refusal names the key and the tick to change on vome.io. " +
				"The reply carries best_practice warnings (templates where a native trigger or condition exists, device " +
				"triggers, mode, durations, unknown entities, …) with the guide section for each; they never block the " +
				"save, and check_only: true returns them without saving. Read ha_get_guide " +
				"name=home-assistant-best-practices first. " +
				"Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true on a direct connection.",
			inputSchema: {
				automation_id: z
					.string()
					.describe("Unique id of the automation (existing id to update, or a new id to create)."),
				config: z
					.record(z.string(), z.unknown())
					.describe("Automation config object: { alias, trigger, condition, action, mode, ... }."),
				check_only: z
					.boolean()
					.optional()
					.describe("Only run the best-practice check and return its warnings; save nothing (needs no write access)."),
				if_revision: ifRevisionSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ automation_id, config, check_only, if_revision }) =>
			runTool(ctx.logger, "ha_set_automation", async () => {
				if (check_only) {
					return jsonResult({ saved: false, automation_id, ...(await bestPracticeReply(ctx, "automation", config, false)) });
				}
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const changed = await changedSince(if_revision, "ha_get_automation", () =>
					ctx.rest.getAutomationConfig(automation_id)
				);
				if (changed) return changed;
				const result = await ctx.rest.upsertAutomationConfig(automation_id, config);
				return jsonResult({
					saved: true,
					automation_id,
					result,
					hint: "Verify with ha_get_state on automation." + automation_id + " or ha_check_config.",
					...(await bestPracticeReply(ctx, "automation", config, true))
				});
			})
	);

	server.registerTool(
		"ha_delete_automation",
		{
			title: "Delete automation",
			description:
				"Delete an automation by its unique id. Requires HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true.",
			inputSchema: {
				automation_id: z.string().describe("Unique id of the automation to delete.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ automation_id }) =>
			runTool(ctx.logger, "ha_delete_automation", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				try {
					const result = await ctx.rest.deleteAutomationConfig(automation_id);
					return jsonResult({ deleted: true, automation_id, result });
				} catch (error) {
					if (!isNotFound(error)) throw error;
					const state = await findAutomationState(ctx, automation_id).catch(() => undefined);
					if (!state) {
						return errorResult(`Nothing deleted: no automation has the unique id '${automation_id}'.`);
					}
					const otherId = automationIdOf(state);
					if (otherId && otherId !== automation_id) {
						return errorResult(`Nothing deleted: ${otherAutomationMessage(automation_id, state, otherId)}`);
					}
					return errorResult(`Nothing deleted: ${notInEditorMessage(automation_id, state, automation_id)}`);
				}
			})
	);

	server.registerTool(
		"ha_trigger_automation",
		{
			title: "Trigger automation",
			description:
				"Manually run an automation's actions now (automation.trigger). Accepts entity_id or unique id. Set skip_condition=false to also evaluate conditions. " +
				"Through Vome running it needs ha:write, and the portal checks what its actions reach: one that reaches a " +
				"lock, alarm, cover, valve or camera (directly, through a device, an area, a script or a scene) needs that " +
				"device's tick on the key, and the refusal says which. Requires writes to be enabled on a direct connection.",
			inputSchema: {
				automation: z.string().describe("entity_id (automation.xxx) or unique id."),
				skip_condition: z
					.boolean()
					.optional()
					.describe("Skip the automation's conditions (default true).")
			},
			annotations: { readOnlyHint: false, openWorldHint: true }
		},
		async ({ automation, skip_condition }) =>
			runTool(ctx.logger, "ha_trigger_automation", async () => {
				const decision = evaluateDomainWrite("automation", ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const state = await findAutomationState(ctx, automation);
				if (!state) {
					return errorResult(`No automation matched '${automation}'.`);
				}
				await ctx.rest.callService(
					"automation",
					"trigger",
					{ skip_condition: skip_condition ?? true },
					{ entity_id: state.entity_id }
				);
				return jsonResult({ triggered: state.entity_id });
			})
	);
}
