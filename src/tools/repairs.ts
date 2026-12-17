import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";

/**
 * Repairs (Settings → Repairs): the issues integrations raise when something
 * needs a person, such as a deprecated YAML option, a broken device, or a
 * breaking change on the way. Home Assistant has them over WebSocket only, and
 * an issue carries just a translation key: the words are in the
 * integration's translations, so this fetches those and fills the
 * placeholders in. Found on GamlaBio, 16 Nov 2026: Supernotify raised one about
 * YAML recipients, and an agent could fix the YAML but not see the repair, nor
 * tell whether it had gone.
 */

export interface RepairIssue {
	issue_id: string;
	domain: string;
	issue_domain?: string | null;
	translation_key?: string | null;
	translation_placeholders?: Record<string, string> | null;
	severity?: string;
	is_fixable?: boolean;
	ignored?: boolean;
	created?: string;
	breaks_in_ha_version?: string | null;
	learn_more_url?: string | null;
	dismissed_version?: string | null;
	[key: string]: unknown;
}

const SEVERITIES = ["critical", "error", "warning"] as const;

function fill(text: string | undefined, placeholders: Record<string, string> | null | undefined): string | undefined {
	if (text === undefined) return undefined;
	return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, key: string) =>
		placeholders && key in placeholders ? String(placeholders[key]) : whole
	);
}

/**
 * The title and description an issue shows in the UI.
 *
 * The words belong to the integration that *raised* the issue (`domain`), not
 * the one it is about (`issue_domain`): Spook raises "automation uses things
 * that are gone" with issue_domain "automation", and Home Assistant itself
 * raises deprecated-YAML issues about other integrations. Looking under
 * issue_domain first returned every one of those with no text at all (GamlaBio,
 * 17 Dec 2026: 26 Spook repairs, all title null). issue_domain stays as the
 * fallback for anything that does keep its strings there.
 *
 * A fixable issue has no description of its own; what the UI shows is the first
 * step of its fix flow, a confirm form or (Spook) a menu called init. The
 * menu's choices come back as fix_options, since they are what "fix it" means.
 */
export function describeIssue(issue: RepairIssue, resources: Record<string, string>) {
	const key = issue.translation_key ?? issue.issue_id;
	const placeholders = issue.translation_placeholders ?? undefined;
	const owners = [...new Set([issue.domain, issue.issue_domain].filter((o): o is string => Boolean(o)))];
	let title: string | undefined;
	let description: string | undefined;
	let fixOptions: Record<string, string> | undefined;
	for (const owner of owners) {
		const base = `component.${owner}.issues.${key}`;
		const steps = `${base}.fix_flow.step.`;
		const stepDescription = () => {
			for (const step of ["init", "confirm"]) {
				if (resources[`${steps}${step}.description`] !== undefined) return resources[`${steps}${step}.description`];
			}
			const any = Object.keys(resources).find((k) => k.startsWith(steps) && k.endsWith(".description"));
			return any ? resources[any] : undefined;
		};
		title ??= fill(resources[`${base}.title`] ?? resources[`${steps}init.title`] ?? resources[`${steps}confirm.title`], placeholders);
		description ??= fill(resources[`${base}.description`] ?? stepDescription(), placeholders);
		if (!fixOptions) {
			const menu = `${steps}init.menu_options.`;
			const options = Object.keys(resources).filter((k) => k.startsWith(menu));
			if (options.length > 0) {
				fixOptions = Object.fromEntries(
					options.map((k) => [k.slice(menu.length), fill(resources[k], placeholders) ?? ""])
				);
			}
		}
	}
	return {
		title: title ?? null,
		description: description ?? null,
		...(fixOptions ? { fix_options: fixOptions } : {})
	};
}

/** Every integration whose translations may hold an issue's words: the raiser first, then the one it is about. */
export function translationOwners(issues: RepairIssue[]): string[] {
	return [...new Set(issues.flatMap((issue) => [issue.domain, issue.issue_domain]).filter((o): o is string => Boolean(o)))];
}


const VOME_ONLY =
	"This needs a home connected through Vome: deciding which statistics have no entity, and leaving " +
	"alone the ones the energy dashboard uses, is done there. On a direct connection use the " +
	"Statistics page in Developer tools.";

interface FixFlowStep {
	flow_id?: string;
	type?: string;
	menu_options?: string[] | Record<string, string>;
	data_schema?: unknown[];
	reason?: string;
}

/**
 * The fix flow over Home Assistant's own REST API, for a direct connection:
 * start it, answer a menu or a bare confirmation, report how it ended. A
 * flow that wants a form filled in is closed again and left for a person.
 */
async function fixRepairDirect(ctx: ToolContext, domain: string, issueId: string, option?: string) {
	const listed = await ctx.rest.sendWsCommand<{ issues?: RepairIssue[] }>({ type: "repairs/list_issues" });
	const issue = (listed?.issues ?? []).find((i) => i.domain === domain && i.issue_id === issueId);
	if (!issue) {
		throw new Error(`No repair ${domain}/${issueId}. ha_list_repairs lists them.`);
	}
	if (!issue.is_fixable) {
		throw new Error("That repair has no fix Home Assistant can run; put it right where it is set.");
	}
	const base = "/api/repairs/issues/fix";
	const started = await ctx.rest.request<FixFlowStep>(base, {
		method: "POST",
		body: { handler: domain, issue_id: issueId }
	});
	const flowId = started?.flow_id;
	if (!flowId || !/^[A-Za-z0-9_-]{1,128}$/.test(flowId)) {
		throw new Error("Home Assistant would not start the fix.");
	}
	const abandon = () => ctx.rest.request(`${base}/${flowId}`, { method: "DELETE" }).catch(() => undefined);
	let body: Record<string, unknown>;
	if (started.type === "menu") {
		const offered = Array.isArray(started.menu_options)
			? started.menu_options
			: Object.keys(started.menu_options ?? {});
		if (!option || !offered.includes(option)) {
			await abandon();
			throw new Error(`The fix does not offer ${JSON.stringify(option ?? "")}. It offers: ${offered.join(", ")}.`);
		}
		body = { next_step_id: option };
	} else if (started.type === "form" && !(started.data_schema ?? []).length) {
		body = {};
	} else {
		await abandon();
		throw new Error("The fix asks for more than a choice. Finish it in Settings → Repairs.");
	}
	const finished = await ctx.rest.request<FixFlowStep>(`${base}/${flowId}`, { method: "POST", body });
	if (finished?.type === "create_entry") {
		return { domain, issue_id: issueId, outcome: "fixed", option: option ?? null };
	}
	if (finished?.type === "abort") {
		return { domain, issue_id: issueId, outcome: "aborted", reason: finished.reason ?? null };
	}
	if (finished?.flow_id) {
		await ctx.rest.request(`${base}/${finished.flow_id}`, { method: "DELETE" }).catch(() => undefined);
	}
	throw new Error("The fix wants another step this cannot answer. Finish it in Settings → Repairs.");
}

export function registerRepairTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_repairs",
		{
			title: "List repairs (Settings → Repairs)",
			description:
				"List the issues integrations have raised in Settings → Repairs, in the words the UI " +
				"shows: title and description, with severity, the integration, whether HA can fix it " +
				"from the UI (is_fixable), the version it breaks in, and a learn-more link. Ignored ones " +
				"are left out unless include_ignored. Use after editing configuration to see whether a " +
				"repair has gone; most clear only after a restart or a reload of the integration.",
			inputSchema: {
				domain: z
					.string()
					.optional()
					.describe("Only issues raised by this integration (or about it), e.g. 'supernotify'."),
				include_ignored: z.boolean().optional().describe("Also list issues someone has ignored."),
				language: z.string().optional().describe("Language for the text (default 'en').")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ domain, include_ignored, language }) =>
			runTool(ctx.logger, "ha_list_repairs", async () => {
				const listed = await ctx.rest.sendWsCommand<{ issues?: RepairIssue[] }>({ type: "repairs/list_issues" });
				const all = Array.isArray(listed?.issues) ? listed.issues : [];
				const issues = all.filter(
					(issue) =>
						(include_ignored || !issue.ignored) &&
						(!domain || issue.domain === domain || issue.issue_domain === domain)
				);

				let resources: Record<string, string> = {};
				let translationsError: string | undefined;
				const owners = translationOwners(issues);
				if (owners.length > 0) {
					try {
						const got = await ctx.rest.sendWsCommand<{ resources?: Record<string, string> }>({
							type: "frontend/get_translations",
							language: language ?? "en",
							category: "issues",
							integration: owners
						});
						resources = got?.resources ?? {};
					} catch (err) {
						translationsError = err instanceof Error ? err.message : String(err);
					}
				}

				const rank = (s?: string) => {
					const i = SEVERITIES.indexOf((s ?? "") as (typeof SEVERITIES)[number]);
					return i < 0 ? SEVERITIES.length : i;
				};
				const rows = issues
					.map((issue) => ({
						...describeIssue(issue, resources),
						domain: issue.domain,
						issue_id: issue.issue_id,
						severity: issue.severity ?? null,
						is_fixable: issue.is_fixable ?? false,
						ignored: issue.ignored ?? false,
						created: issue.created ?? null,
						breaks_in_ha_version: issue.breaks_in_ha_version ?? null,
						learn_more_url: issue.learn_more_url ?? null,
						translation_key: issue.translation_key ?? null,
						translation_placeholders: issue.translation_placeholders ?? null,
						...(issue.issue_domain && issue.issue_domain !== issue.domain ? { issue_domain: issue.issue_domain } : {})
					}))
					.sort((a, b) => rank(a.severity ?? undefined) - rank(b.severity ?? undefined));

				return jsonResult({
					count: rows.length,
					ignored_hidden: include_ignored ? 0 : all.filter((issue) => issue.ignored).length,
					issues: rows,
					...(translationsError ? { translations_error: translationsError } : {})
				});
			})
	);

	server.registerTool(
		"ha_ignore_repair",
		{
			title: "Ignore or un-ignore a repair",
			description:
				"Ignore a repair (Settings → Repairs → Ignore), or bring an ignored one back with " +
				"ignore: false. This hides it; it fixes nothing. Fix the cause where you can and use " +
				"this for issues that are known and accepted. Get domain and issue_id from " +
				"ha_list_repairs. Requires config-write (ha:config).",
			inputSchema: {
				domain: z.string().describe("The issue's domain, from ha_list_repairs."),
				issue_id: z.string().describe("The issue's issue_id, from ha_list_repairs."),
				ignore: z.boolean().optional().describe("false un-ignores it (default true).")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
		},
		async ({ domain, issue_id, ignore }) =>
			runTool(ctx.logger, "ha_ignore_repair", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const listed = await ctx.rest.sendWsCommand<{ issues?: RepairIssue[] }>({ type: "repairs/list_issues" });
				const found = (listed?.issues ?? []).find((issue) => issue.domain === domain && issue.issue_id === issue_id);
				if (!found) {
					return errorResult(`No repair ${domain}/${issue_id}. ha_list_repairs (include_ignored) lists them.`);
				}
				const wanted = ignore ?? true;
				await ctx.rest.sendWsCommand({ type: "repairs/ignore_issue", domain, issue_id, ignore: wanted });
				return jsonResult({ domain, issue_id, ignored: wanted, was_ignored: found.ignored ?? false });
			})
	);

	server.registerTool(
		"ha_fix_repair",
		{
			title: "Run a repair's own fix",
			description:
				"Run one option of a fixable repair's fix (Settings → Repairs → the repair → the choice), " +
				"start to finish. ha_list_repairs shows which repairs are fixable and their fix_options " +
				"(for example remove, ignore, manage); a repair that only asks for confirmation needs no " +
				"option. Some options delete things — an empty area, an unused label, an unused custom " +
				"integration — so say what goes and confirm with the user first. A fix that wants a form " +
				"filled in is left for a person. Not for clearing statistics in bulk: through Vome that is " +
				"refused, use ha_review_statistics and ha_clear_statistics. Requires config-write (ha:config).",
			inputSchema: {
				domain: z.string().describe("The issue's domain, from ha_list_repairs."),
				issue_id: z.string().describe("The issue's issue_id, from ha_list_repairs."),
				option: z.string().optional().describe("Which fix option to run, one of the repair's fix_options.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		async ({ domain, issue_id, option }) =>
			runTool(ctx.logger, "ha_fix_repair", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (ctx.rest.runOperation) {
					return jsonResult(
						await ctx.rest.runOperation("fix_repair", { domain, issue_id, ...(option ? { option } : {}) })
					);
				}
				return jsonResult(await fixRepairDirect(ctx, domain, issue_id, option));
			})
	);

	server.registerTool(
		"ha_review_statistics",
		{
			title: "Review statistics that have no entity",
			description:
				"For long-term statistics whose entity is gone (Spook's 'orphaned statistics', or the " +
				"Statistics page's 'no longer provided'): list what each still holds — its unit and which " +
				"months of history — in groups: used by the energy dashboard, running totals such as meter " +
				"readings, measurements, and short-lived ones with under two months of data. No readings " +
				"are returned, only how much history there is. Read this before ha_clear_statistics, and " +
				"ask the user about running totals: they can be the only copy of years of energy history. " +
				"Needs a home connected through Vome.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_review_statistics", async () => {
				if (!ctx.rest.runOperation) {
					return errorResult(VOME_ONLY);
				}
				return jsonResult(await ctx.rest.runOperation("review_statistics"));
			})
	);

	server.registerTool(
		"ha_clear_statistics",
		{
			title: "Clear chosen statistics that have no entity",
			description:
				"Delete the long-term history of chosen statistics that have no entity. This cannot be " +
				"undone without a backup, so confirm with the user first and say what goes. Choose either " +
				"statistic_ids (up to 40) or a group from ha_review_statistics (totals, measurements, " +
				"short_lived), optionally only the ids matching some text, and minus any to keep. Whatever " +
				"is asked, anything that has an entity again or that the energy dashboard uses is left " +
				"alone, and the reply says what was cleared and what was left. Needs a home connected " +
				"through Vome, and config-write (ha:config).",
			inputSchema: {
				statistic_ids: z.array(z.string()).max(40).optional().describe("The statistics to clear, by id."),
				group: z
					.enum(["totals", "measurements", "short_lived"])
					.optional()
					.describe("Clear a whole group from ha_review_statistics instead of naming ids."),
				matching: z
					.array(z.string())
					.optional()
					.describe("With group: only ids containing one of these, e.g. ['192_168_1_160']."),
				keep: z.array(z.string()).optional().describe("Ids to leave alone.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
		},
		async ({ statistic_ids, group, matching, keep }) =>
			runTool(ctx.logger, "ha_clear_statistics", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (!ctx.rest.runOperation) {
					return errorResult(VOME_ONLY);
				}
				return jsonResult(
					await ctx.rest.runOperation("clear_statistics", {
						...(statistic_ids?.length ? { statistic_ids } : {}),
						...(group ? { group } : {}),
						...(matching?.length ? { matching } : {}),
						...(keep?.length ? { keep } : {})
					})
				);
			})
	);
}
