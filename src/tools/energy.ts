import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";

/**
 * The Energy dashboard's configuration: which statistics are grid import and
 * export, solar, batteries, gas, water and heat, which devices are tracked, and
 * (from Home Assistant 2027.1) fixed costs such as a monthly grid fee.
 *
 * It lives in Home Assistant's .storage (never served as a file), so the only
 * way to see or change it was the dashboard's settings page. Home Assistant
 * keeps it as a handful of lists and `energy/save_prefs` replaces each list
 * it is given whole — so the tool sends only the lists named and the way to
 * add one device is read, append, save. The dashboard's own checks
 * (`energy/validate`: wrong unit, wrong state_class, a statistic that has
 * gone) come back with every read and after every save, since a list that
 * saves fine can still draw an empty graph.
 *
 * Home Assistant 2027.1 renamed the lists. `energy_sources` became `sources`,
 * where each entry has a resource and a type, and the `device_consumption*`
 * lists became one `devices` list. It still answers with both and takes either
 * until 2028.1; anything older knows only the old ones and refuses the new. So
 * the read shows one format, the one to send back, and the save takes both.
 */

type Prefs = Record<string, unknown>;

/** HA answers get_prefs with an error until the dashboard has been set up once. */
async function readPrefs(ctx: ToolContext): Promise<Prefs | null> {
	try {
		return await ctx.ws.sendCommand<Prefs>({ type: "energy/get_prefs" });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/not_found|no prefs|not configured/i.test(message)) return null;
		throw error;
	}
}

async function validate(ctx: ToolContext): Promise<unknown> {
	try {
		return withoutRepeats(await ctx.ws.sendCommand<Prefs>({ type: "energy/validate" }));
	} catch (error) {
		return { unavailable: error instanceof Error ? error.message : String(error) };
	}
}

/** The lists of before 2027.1, which 2027.1 still repeats next to the new ones. */
const OLD_LISTS = [
	"energy_sources",
	"device_consumption",
	"device_consumption_water",
	"device_consumption_gas",
	"device_consumption_heat"
] as const;

function isNewFormat(prefs: Prefs | null): boolean {
	return Array.isArray(prefs?.sources);
}

/** The setup in one format: without the repeats 2027.1 adds for older clients. */
function withoutRepeats(prefs: Prefs): Prefs {
	if (!isNewFormat(prefs)) return prefs;
	const out: Prefs = { ...prefs };
	for (const key of OLD_LISTS) delete out[key];
	if (Array.isArray(out.fixed_costs)) {
		out.fixed_costs = (out.fixed_costs as Array<Record<string, unknown>>).map((cost) => {
			if (cost.resource === undefined) return cost;
			const { type: _old, ...rest } = cost;
			return rest;
		});
	}
	return out;
}

/**
 * A refusal of the list itself, which is how a Home Assistant older than 2027.1
 * answers the new names, and not of something inside it. The first wording is
 * 2026.12's, the second that of the versions before it.
 */
const UNKNOWN_LIST =
	/not a valid option at '(sources|devices|fixed_costs)'|extra keys not allowed @ data\['(sources|devices|fixed_costs)'\](?!\[)/;

const LIST = z.array(z.record(z.string(), z.unknown()));

export function registerEnergyTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_get_energy_prefs",
		{
			title: "Read the Energy dashboard's setup",
			description:
				"Read the Energy dashboard's configuration: its sources (grid with import/export statistics and " +
				"tariffs, solar, battery, gas, water, heat), the devices it breaks usage down by, and fixed " +
				"costs such as a monthly grid fee. Home Assistant 2027.1 and later answers with sources, " +
				"devices and fixed_costs; older versions with energy_sources and device_consumption, and have " +
				"no heat or fixed costs. Comes with the dashboard's own validation: a statistic with the " +
				"wrong unit or state_class, or one that no longer exists, shows here and as an empty graph " +
				"there. 'configured: false' means the dashboard has never been set up.",
			inputSchema: {
				include_validation: z.boolean().optional().describe("Run the dashboard's checks too (default true).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ include_validation }) =>
			runTool(ctx.logger, "ha_get_energy_prefs", async () => {
				const prefs = await readPrefs(ctx);
				const result: Record<string, unknown> = { configured: prefs !== null, prefs: prefs ? withoutRepeats(prefs) : {} };
				if (include_validation ?? true) result.validation = await validate(ctx);
				return jsonResult(result);
			})
	);

	server.registerTool(
		"ha_set_energy_prefs",
		{
			title: "Change the Energy dashboard's setup",
			description:
				"Save the Energy dashboard's configuration. Each list you pass REPLACES that list whole; " +
				"lists you leave out stay as they are. So read it first with ha_get_energy_prefs, change " +
				"the list, and send back all of it under the name the read gave it — sending one device " +
				"drops every other device. Entries use statistic ids, which for a sensor are its entity_id.\n\n" +
				"Home Assistant 2027.1 and later: sources, devices, fixed_costs. E.g. a grid connection " +
				"{\"resource\": \"electricity\", \"type\": \"meter\", \"stat_energy_from\": \"sensor.import_kwh\", " +
				"\"stat_energy_to\": null, \"entity_energy_price\": \"sensor.price\"}; solar is type production, a " +
				"battery storage, whole-home use home; gas, water and heat are each a resource with type meter. " +
				"A device {\"resource\": \"electricity\", \"stat_consumption\": \"sensor.washer_energy\", \"name\": " +
				"\"Washer\"}. A fixed cost {\"resource\": \"electricity\", \"name\": \"Grid fee\", \"number_amount\": 250, " +
				"\"period\": \"month\"} (or day, year; entity_amount names an entity instead of number_amount).\n\n" +
				"Before 2027.1: energy_sources and device_consumption, the same entries without resource and " +
				"with type grid, solar, battery, home, gas or water; no heat and no fixed costs.\n\n" +
				"Energy statistics need state_class total or total_increasing and an energy unit. The " +
				"dashboard's validation comes back afterwards: check it. Requires HA_ALLOW_CONFIG_WRITE (ha:config).",
			inputSchema: {
				sources: LIST.optional().describe("2027.1 and later: every source (grid, solar, battery, home, gas, water, heat)."),
				devices: LIST.optional().describe("2027.1 and later: every tracked device, whatever it uses."),
				fixed_costs: LIST
					.optional()
					.describe("2027.1 and later: every fixed cost. Keep the id of existing ones; a new one gets an id if you leave it out."),
				energy_sources: LIST.optional().describe("Before 2027.1: every energy source (grid, solar, battery, home, gas, water)."),
				device_consumption: LIST.optional().describe("Before 2027.1: every tracked electrical device."),
				device_consumption_water: LIST
					.optional()
					.describe("Before 2027.1: every tracked water-using device."),
				device_consumption_gas: LIST
					.optional()
					.describe("Home Assistant 2026.12 only: every tracked gas-using device.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async (lists) =>
			runTool(ctx.logger, "ha_set_energy_prefs", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) return errorResult(`Refused: ${decision.reason}`);
				const given = Object.fromEntries(Object.entries(lists).filter(([, value]) => value !== undefined));
				const names = Object.keys(given);
				if (names.length === 0) {
					return errorResult(
						"Nothing to save: pass sources, devices or fixed_costs (Home Assistant 2027.1 and later), " +
							"or energy_sources or device_consumption (before)."
					);
				}
				const old = names.filter((name) => (OLD_LISTS as readonly string[]).includes(name));
				if (old.length > 0 && old.length < names.length) {
					return errorResult(
						`Not saved: ${old.join(", ")} is the format of before Home Assistant 2027.1 and can't be mixed with ` +
							"sources, devices or fixed_costs. Use the names ha_get_energy_prefs shows for this home."
					);
				}
				if (lists.fixed_costs) {
					given.fixed_costs = lists.fixed_costs.map((cost) => ({ ...cost, id: cost.id ?? randomUUID() }));
				}
				let saved: Prefs;
				try {
					saved = await ctx.ws.sendCommand<Prefs>({ type: "energy/save_prefs", ...given });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (old.length === 0 && UNKNOWN_LIST.test(message)) {
						return errorResult(
							"Not saved: this Home Assistant is older than 2027.1. Use energy_sources and device_consumption " +
								"as ha_get_energy_prefs shows them; heat and fixed costs need 2027.1."
						);
					}
					throw error;
				}
				return jsonResult({ saved: true, prefs: withoutRepeats(saved), validation: await validate(ctx) });
			})
	);
}
