import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite, evaluateDomainWrite, extractDomain } from "../safety.js";
import { HaApiError } from "../ha/restClient.js";
import type { HaState } from "../ha/types.js";
import { errorResult, getFriendlyName, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE, CONTROL_NOTE } from "./wsCommands.js";
import { changedSince, ifRevisionSchema, revisionOf } from "./revision.js";

/**
 * Scenes, by the scene editor's config API.
 *
 * A scene is a list of states: turning it on sets every one of them. That is
 * why Vome treats a scene like the devices in it. Saving a scene that sets a
 * lock, alarm, cover, valve or camera needs that device's tick on the key,
 * and so does turning one on; otherwise "Arriving home" would unlock the door
 * for a key the owner never allowed near the lock. The portal refuses both on
 * its own; the checks here are the same rule for a direct connection.
 *
 * Capturing (building the scene from what entities and devices are doing
 * now) follows what the scene editor saves: each entity's state with all its
 * attributes, and a device's entities without the diagnostic, hidden and
 * disabled ones. Logic of capture and the id checks after
 * homeassistant-ai/ha-mcp (MIT): src/ha_mcp/tools/scene_capture.py and
 * scene_checks.py. Written anew here.
 */

/** UI scene ids are epoch milliseconds; a YAML one with an id is a slug. Matches the portal. */
export const SCENE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Domains whose state a scene cannot set; the scene editor leaves them out
 * of a device's entities too.
 */
export const SCENE_SKIPPED_DOMAINS = new Set([
	"sensor",
	"binary_sensor",
	"button",
	"event",
	"update",
	"device_tracker",
	"person",
	"image",
	"weather",
	"sun",
	"zone",
	"image_processing",
	"stt",
	"tts",
	"wake_word",
	"conversation",
	"ai_task",
	"notify"
]);

interface SceneRow {
	entity_id: string;
	name?: string;
	/** Storage id in scenes.yaml; absent for a YAML scene without one (not editable here). */
	id?: string;
	editable: boolean;
	entity_count: number;
	entities?: string[];
	last_activated: string;
}

function sceneMembers(state: HaState): string[] {
	const members = state.attributes?.entity_id;
	if (typeof members === "string") return [members];
	return Array.isArray(members) ? members.filter((m): m is string => typeof m === "string") : [];
}

function sceneRow(state: HaState, withEntities: boolean): SceneRow {
	const id = state.attributes?.id;
	const members = sceneMembers(state);
	return {
		entity_id: state.entity_id,
		name: getFriendlyName(state.attributes ?? {}),
		...(typeof id === "string" && id ? { id } : {}),
		editable: typeof id === "string" && id.length > 0,
		entity_count: members.length,
		...(withEntities ? { entities: members } : {}),
		last_activated: state.state
	};
}

/** A scene's storage id from 'scene.x' (its `id` attribute) or an id as given. */
async function resolveSceneId(ctx: ToolContext, scene: string): Promise<{ id: string; entity_id?: string }> {
	if (!scene.startsWith("scene.")) {
		if (!SCENE_ID.test(scene)) {
			throw new HaApiError(`'${scene}' is not a scene id or a scene.* entity id.`, 400, "");
		}
		return { id: scene };
	}
	const state = await ctx.rest.getState(scene);
	const id = state.attributes?.id;
	if (typeof id !== "string" || !id) {
		throw new HaApiError(
			`${scene} has no id, so it is defined in YAML outside scenes.yaml and the scene editor cannot change it. ` +
				"Edit the YAML file it is in instead (ha_read_config_file / ha_edit_config_file, which need ha:files).",
			400,
			""
		);
	}
	return { id, entity_id: scene };
}

/** Entities of these devices a scene would capture, as the scene editor lists them. */
async function deviceEntities(ctx: ToolContext, deviceIds: string[]): Promise<{ byDevice: Record<string, string[]> }> {
	const registry = await ctx.ws.listEntities();
	const wanted = new Set(deviceIds);
	const byDevice: Record<string, string[]> = Object.fromEntries(deviceIds.map((d) => [d, [] as string[]]));
	for (const entry of registry) {
		if (!entry.device_id || !wanted.has(entry.device_id)) continue;
		if (entry.entity_category || entry.hidden_by || entry.disabled_by) continue;
		if (SCENE_SKIPPED_DOMAINS.has(extractDomain(entry.entity_id))) continue;
		byDevice[entry.device_id]!.push(entry.entity_id);
	}
	return { byDevice };
}

/** The entities a scene config sets. */
export function sceneEntityIds(config: Record<string, unknown>): string[] {
	const entities = config.entities;
	return entities && typeof entities === "object" && !Array.isArray(entities) ? Object.keys(entities) : [];
}

/** A refusal for a scene that sets an entity in a locally denied domain, or null. */
function deniedSceneEntities(entityIds: string[], denyDomains: readonly string[]): string | null {
	const denied = entityIds.filter((e) => denyDomains.includes(extractDomain(e))).sort();
	if (denied.length === 0) return null;
	return (
		`the scene sets ${denied.join(", ")}, in HA_DENY_DOMAINS. Through Vome a scene like this needs that ` +
		"device's tick under 'Also allow sensitive devices' on the key."
	);
}

const sceneSchema = z
	.string()
	.describe("The scene: its entity id ('scene.evening') or its id in scenes.yaml (from ha_list_scenes).");

export function registerSceneTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_scenes",
		{
			title: "List scenes",
			description:
				"List the home's scenes: entity id, name, id in scenes.yaml, whether the scene editor can " +
				"change it (editable: false means YAML outside scenes.yaml), how many entities it sets, and " +
				"when it was last turned on. Optional text filter on entity id or name.",
			inputSchema: {
				contains: z.string().optional().describe("Only scenes whose entity id or name contains this."),
				include_entities: z.boolean().optional().describe("Also list the entities each scene sets.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ contains, include_entities }) =>
			runTool(ctx.logger, "ha_list_scenes", async () => {
				const needle = contains?.toLowerCase();
				const rows = (await ctx.rest.getStates())
					.filter((s) => s.entity_id.startsWith("scene."))
					.map((s) => sceneRow(s, include_entities ?? false))
					.filter((r) => !needle || r.entity_id.includes(needle) || (r.name ?? "").toLowerCase().includes(needle))
					.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
				return jsonResult({ count: rows.length, scenes: rows });
			})
	);

	server.registerTool(
		"ha_get_scene",
		{
			title: "Get scene config",
			description:
				"Get a scene's config as the scene editor stores it: name, icon, and each entity with the " +
				"state and attributes the scene sets.",
			inputSchema: { scene: sceneSchema },
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ scene }) =>
			runTool(ctx.logger, "ha_get_scene", async () => {
				const { id, entity_id } = await resolveSceneId(ctx, scene);
				const config = await ctx.rest.getSceneConfig(id);
				return jsonResult({ id, ...(entity_id ? { entity_id } : {}), revision: revisionOf(config), config });
			})
	);

	server.registerTool(
		"ha_set_scene",
		{
			title: "Create or update scene",
			description:
				"Create or update a scene. Give config ({ name, icon, entities: { 'light.hall': { state: 'on', " +
				"brightness: 120 } } }), or capture what entities and devices are doing now " +
				"(capture_entities, capture_devices), as the scene editor's 'save' does; both together " +
				"capture into the given config. Updating an existing scene with only captures adds them to " +
				"it. Leave scene_id out to create a new one. A scene that sets a lock, alarm, cover, valve " +
				"or camera also needs that device's tick on the key, because turning the scene on sets it. " +
				CONFIGURE_NOTE,
			inputSchema: {
				scene_id: sceneSchema.optional(),
				config: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Scene config: { name, icon?, entities: { entity_id: state or { state, ...attributes } } }."),
				capture_entities: z
					.array(z.string())
					.optional()
					.describe("Entities whose current state and attributes the scene saves."),
				capture_devices: z
					.array(z.string())
					.optional()
					.describe("Devices (ids from ha_list_devices) whose controllable entities the scene saves."),
				if_revision: ifRevisionSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ scene_id, config, capture_entities, capture_devices, if_revision }) =>
			runTool(ctx.logger, "ha_set_scene", async () => {
				const safety = ctx.instances.currentSafety();
				const decision = evaluateConfigWrite(safety);
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const captures = capture_entities ?? [];
				const devices = capture_devices ?? [];
				if (!config && captures.length === 0 && devices.length === 0) {
					return errorResult("Give config, or entities or devices to capture.");
				}
				const target = scene_id ? await resolveSceneId(ctx, scene_id) : { id: String(Date.now()) };
				const body: Record<string, unknown> = { ...(config ?? {}) };
				if ("platform" in body || "states" in body) {
					return errorResult(
						"config is one scene, not a 'platform:' stanza: pass name and entities, without platform or states."
					);
				}
				if (body.id !== undefined && body.id !== null && body.id !== target.id) {
					return errorResult(
						`config.id '${String(body.id)}' is not the scene's id '${target.id}'. Home Assistant would save it ` +
							"as another scene. Leave config.id out; to rename a scene's id, delete it and create it again."
					);
				}
				body.id = target.id;

				const problems: string[] = [];
				let deviceMembers: Record<string, string[]> = {};
				if (captures.length > 0 || devices.length > 0) {
					if (!config && scene_id) {
						// Captures alone add to the scene as it is.
						try {
							Object.assign(body, await ctx.rest.getSceneConfig(target.id), { id: target.id });
						} catch (error) {
							if (!(error instanceof HaApiError && error.status === 404)) throw error;
						}
					}
					deviceMembers = devices.length > 0 ? (await deviceEntities(ctx, devices)).byDevice : {};
					const states = new Map((await ctx.rest.getStates()).map((s) => [s.entity_id, s]));
					const entities: Record<string, unknown> = {
						...((body.entities && typeof body.entities === "object" && !Array.isArray(body.entities)
							? body.entities
							: {}) as Record<string, unknown>)
					};
					const metadata: Record<string, unknown> = {
						...((body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
							? body.metadata
							: {}) as Record<string, unknown>)
					};
					for (const entityId of captures) {
						const state = states.get(entityId);
						if (!state) {
							problems.push(`no state to capture for ${entityId}`);
							continue;
						}
						// Picked on its own: the scene editor marks it so it lists it as an entity, not a device.
						if (!(entityId in entities)) metadata[entityId] = { entity_only: true };
						entities[entityId] = { ...state.attributes, state: state.state };
					}
					for (const [deviceId, members] of Object.entries(deviceMembers)) {
						const present = members.filter((m) => states.has(m));
						if (present.length === 0) {
							problems.push(`device ${deviceId} has no entity a scene can set`);
							continue;
						}
						for (const entityId of present) {
							const state = states.get(entityId)!;
							entities[entityId] = { ...state.attributes, state: state.state };
						}
					}
					body.entities = entities;
					if (Object.keys(metadata).length > 0) body.metadata = metadata;
				}
				if (problems.length > 0) {
					return errorResult(`Nothing was saved: ${problems.join("; ")}. Check the ids with ha_list_entities / ha_list_devices.`);
				}
				const entityIds = sceneEntityIds(body);
				if (entityIds.length === 0) {
					return errorResult("A scene needs at least one entity in config.entities (entity id → state).");
				}
				const denied = deniedSceneEntities(entityIds, safety.denyDomains);
				if (denied) {
					return errorResult(`Refused: ${denied}`);
				}
				const changed = await changedSince(if_revision, "ha_get_scene", () => ctx.rest.getSceneConfig(target.id));
				if (changed) return changed;
				const result = await ctx.rest.upsertSceneConfig(target.id, body);
				return jsonResult({
					saved: true,
					scene_id: target.id,
					...(target.entity_id ? { entity_id: target.entity_id } : {}),
					entity_count: entityIds.length,
					entities: entityIds,
					result,
					hint:
						"Home Assistant names a new scene's entity from its name (scene.<name>); find it with " +
						"ha_list_scenes and turn it on with ha_activate_scene."
				});
			})
	);

	server.registerTool(
		"ha_delete_scene",
		{
			title: "Delete scene",
			description:
				"Delete a scene from scenes.yaml. Automations, scripts and dashboards that turn it on will fail " +
				"at that step: find them first with ha_search_related item_type='scene'. " +
				CONFIGURE_NOTE,
			inputSchema: { scene: sceneSchema },
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ scene }) =>
			runTool(ctx.logger, "ha_delete_scene", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const { id, entity_id } = await resolveSceneId(ctx, scene);
				const result = await ctx.rest.deleteSceneConfig(id);
				return jsonResult({ deleted: true, scene_id: id, ...(entity_id ? { entity_id } : {}), result });
			})
	);

	server.registerTool(
		"ha_activate_scene",
		{
			title: "Turn on scene",
			description:
				"Turn on one or more scenes (scene.turn_on), optionally over a transition. A scene sets every " +
				"entity in it, so a scene that sets a lock, alarm, cover, valve or camera needs that device's " +
				"tick as well. " +
				CONTROL_NOTE,
			inputSchema: {
				scenes: z.array(z.string()).min(1).describe("Scene entity ids, e.g. ['scene.evening']."),
				transition: z.number().min(0).max(300).optional().describe("Seconds to fade over, where the lights support it.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async ({ scenes, transition }) =>
			runTool(ctx.logger, "ha_activate_scene", async () => {
				const safety = ctx.instances.currentSafety();
				const decision = evaluateDomainWrite("scene", safety);
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const bad = scenes.filter((s) => !/^scene\.[a-z0-9_]+$/.test(s));
				if (bad.length > 0) {
					return errorResult(`Not scene entity ids: ${bad.join(", ")}. List them with ha_list_scenes.`);
				}
				if (safety.denyDomains.length > 0) {
					for (const scene of scenes) {
						const denied = deniedSceneEntities(sceneMembers(await ctx.rest.getState(scene)), safety.denyDomains);
						if (denied) {
							return errorResult(`Refused: ${scene}: ${denied}`);
						}
					}
				}
				const data = transition === undefined ? {} : { transition };
				await ctx.rest.callService("scene", "turn_on", data, { entity_id: scenes });
				return jsonResult({ activated: scenes });
			})
	);
}
