import { z } from "zod";
import { downsample } from "../ha/pixels.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HaState } from "../ha/types.js";
import { HaApiError } from "../ha/restClient.js";
import { getFriendlyName, jsonResult, paginate, runTool, type ToolContext } from "./helpers.js";
import { buildEntityAreaMap, findAreaId } from "./registry.js";

function compactState(state: HaState): Record<string, unknown> {
	return {
		entity_id: state.entity_id,
		state: state.state,
		friendly_name: getFriendlyName(state.attributes) ?? null,
		last_changed: state.last_changed ?? null
	};
}


/** From this many entities, ha_get_state reads every state once instead of each in turn. */
const BULK_FROM = 2;

/**
 * Current states of some entities, as ha_get_state reads them: several at
 * once with one read of every state, one or two each on their own. A missing
 * entity maps to null. `tolerant` also maps any other failure of a single read
 * to null (ha_get_state's long-standing behaviour); without it only a 404
 * does, so a home that stops answering is an error rather than every entity
 * vanishing (what ha_watch_states' polling needs).
 */
export async function readStates(
	ctx: ToolContext,
	entityIds: string[],
	options: { tolerant?: boolean } = {}
): Promise<Map<string, HaState | null>> {
	// Several entities: one read of every state, not one request each. Vome rate-limits each
	// endpoint per key (500 an hour), and a dashboard pane reading twenty entities one by one
	// spent that in minutes, after which every entity read "not found" for the rest of the hour.
	if (entityIds.length > BULK_FROM) {
		const all = new Map((await ctx.rest.getStates()).map((state) => [state.entity_id, state]));
		return new Map(entityIds.map((entityId) => [entityId, all.get(entityId) ?? null]));
	}
	const results = await Promise.all(
		entityIds.map(async (entityId): Promise<[string, HaState | null]> => {
			try {
				return [entityId, await ctx.rest.getState(entityId)];
			} catch (error) {
				if (options.tolerant || (error instanceof HaApiError && error.status === 404)) {
					return [entityId, null];
				}
				throw error;
			}
		})
	);
	return new Map(results);
}

export function registerStateTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_entities",
		{
			title: "List entities",
			description:
				"List entities with their current state. Filter by domain (e.g. 'light'), a free-text search over entity_id and friendly name, and/or an area (id or name). This is the fastest way to discover what exists before calling services or editing automations. Disabled entities have no state and are not listed here: use ha_get_entity_registry with disabled=true. A long list pages: pass the reply's next_offset as offset.",
			inputSchema: {
				domain: z.string().optional().describe("Restrict to one domain, e.g. 'light', 'sensor'."),
				search: z
					.string()
					.optional()
					.describe("Case-insensitive substring matched against entity_id and friendly_name."),
				area: z.string().optional().describe("Area id or name to filter by."),
				limit: z.number().int().positive().optional().describe("Maximum rows to return."),
				offset: z
					.number()
					.int()
					.min(0)
					.optional()
					.describe("Skip this many matching rows; pass next_offset from the previous reply."),
				include_attributes: z
					.boolean()
					.optional()
					.describe("Include full attributes for each entity (default false, compact rows).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ domain, search, area, limit, offset, include_attributes }) =>
			runTool(ctx.logger, "ha_list_entities", async () => {
				const states = await ctx.rest.getStates();
				const needle = search?.trim().toLowerCase();

				let areaId: string | undefined;
				let areaMap: Map<string, string | null> | undefined;
				if (area) {
					const areas = await ctx.ws.listAreas();
					areaId = findAreaId(areas, area);
					if (!areaId) {
						return jsonResult({ total: 0, returned: 0, entities: [], note: `No area matched '${area}'.` });
					}
					areaMap = await buildEntityAreaMap(ctx.ws);
				}

				const filtered = states.filter((state) => {
					if (domain && !state.entity_id.startsWith(`${domain}.`)) {
						return false;
					}
					if (areaId && areaMap && areaMap.get(state.entity_id) !== areaId) {
						return false;
					}
					if (needle) {
						const haystack = `${state.entity_id} ${getFriendlyName(state.attributes) ?? ""}`.toLowerCase();
						if (!haystack.includes(needle)) {
							return false;
						}
					}
					return true;
				});

				const limited = paginate(filtered, { offset, limit, cap: ctx.config.maxResults });
				const rows = limited.items.map((state) =>
					include_attributes ? state : compactState(state)
				);
				return jsonResult({
					total: limited.total,
					returned: limited.returned,
					offset: limited.offset,
					truncated: limited.truncated,
					...(limited.next_offset !== undefined ? { next_offset: limited.next_offset } : {}),
					entities: rows
				});
			})
	);

	server.registerTool(
		"ha_get_state",
		{
			title: "Get entity state",
			description:
				"Get the full state and attributes for one or more entities. Use this to read exact current values before changing them or writing template/automation logic.",
			inputSchema: {
				entity_ids: z
					.array(z.string())
					.min(1)
					.describe("One or more entity_ids, e.g. ['light.kitchen','sensor.outside_temp'].")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ entity_ids }) =>
			runTool(ctx.logger, "ha_get_state", async () => {
				const states = await readStates(ctx, entity_ids, { tolerant: true });
				return jsonResult({
					entities: entity_ids.map((entityId) => {
						const state = states.get(entityId) ?? null;
						return state ? { entity_id: entityId, found: true, state } : { entity_id: entityId, found: false, state: null };
					})
				});
			})
	);

	server.registerTool(
		"ha_get_history",
		{
			title: "Get entity history",
			description:
				"Get historical state changes for one or more entities over a time window. Times are ISO 8601 (e.g. 2026-06-05T06:00:00+00:00). Defaults to the last day if no start_time is given; with a start_time and no end_time it runs up to now (Home Assistant on its own would stop 24 hours after the start).",
			inputSchema: {
				entity_ids: z.array(z.string()).min(1).describe("Entities to fetch history for."),
				start_time: z.string().optional().describe("ISO 8601 start timestamp."),
				end_time: z.string().optional().describe("ISO 8601 end timestamp."),
				minimal: z
					.boolean()
					.optional()
					.describe("Return minimal response (state + last_changed only) to reduce size."),
				max_points: z
					.number()
					.int()
					.min(2)
					.max(2000)
					.optional()
					.describe(
						"Return each series as at most this many [time, value] points: numbers averaged per time bucket, " +
							"other states as each bucket's last. For charts: a day of a sensor can be thousands of states."
					)
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ entity_ids, start_time, end_time, minimal, max_points }) =>
			runTool(ctx.logger, "ha_get_history", async () => {
				const history = await ctx.rest.getHistory({
					entityIds: entity_ids,
					startTime: start_time,
					// Home Assistant ends an open window 24 hours after its start,
					// so "since Monday" quietly came back as Monday only.
					endTime: end_time ?? (start_time ? new Date().toISOString() : undefined),
					minimalResponse: minimal ?? true,
					significantChangesOnly: false
				});
				if (max_points) {
					// Compact: per entity, its unit and its points; the first state of a series carries the entity id.
					return jsonResult({
						series: history.map((states, i) => ({
							entity_id: states[0]?.entity_id ?? entity_ids[i] ?? null,
							unit: (states[0]?.attributes?.unit_of_measurement as string | undefined) ?? null,
							points: downsample(states, max_points)
						}))
					});
				}
				return jsonResult({ series: history });
			})
	);
}
