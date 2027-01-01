import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { errorResult, runTool, textResult, type ToolContext } from "../tools/helpers.js";
import { entityIdsIn, lintConfig, MAX_WARNINGS, type LintKind } from "./bestPractice.js";
import { findGuide, guideIndex, guideUri, listGuides, lookupGuide, mimeTypeFor } from "./guides.js";

/**
 * What the server tells a client about the guides when a session opens.
 * Clients show the model these instructions up front, which is the one
 * place an agent reads before its first call.
 */
export const GUIDANCE_INSTRUCTIONS =
	"Before you build or change an automation, script, dashboard, ESPHome device or Node-RED flow, read the " +
	"matching guide: ha_get_guide with no arguments lists them (they are also skill:// resources and prompts). " +
	"Saving an automation, script or dashboard returns best_practice warnings: fix them, or tell the user why " +
	"not. Through Vome, a refusal names the permission the home's owner controls on the key at vome.io: tell the " +
	"user which one, and never work around it.";

/**
 * The session's instructions: what to do first when the key reaches no home,
 * then how a compact session reaches its tools (one sentence, and no call
 * works without it), then the owner's rules, then the guides. The rules come before the guides
 * because Claude Code keeps only about 2 KB of this.
 */
export function serverInstructions(
	options: { noHomeYet?: string; ownerRules?: string; compact?: string } = {}
): string {
	return [options.noHomeYet, options.compact, options.ownerRules, GUIDANCE_INSTRUCTIONS].filter(Boolean).join("\n\n");
}

/**
 * `ha_get_guide`, for clients that only call tools. Registered on the server
 * itself rather than through the instance wrappers: it reads no home, so it
 * works in a session with none, and its reply is not stamped with one.
 */
export function registerGuideTool(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_get_guide",
		{
			title: "Read a guide",
			description:
				"Guides for building in Home Assistant through this server. Read the matching one before you build or " +
				"change an automation, script, dashboard, ESPHome device or Node-RED flow. No arguments: the list. " +
				"name: one guide. file: one of its files, cut to one section with #anchor " +
				"(e.g. 'home-assistant-best-practices/references/triggers-and-conditions.md#native-conditions', as the " +
				"best_practice warnings on saves name them). Vome's own guides say what each refusal means and which " +
				"permission on the key the owner can tick at vome.io; the Home Assistant best practices are " +
				"homeassistant-ai/skills (MIT). Read-only; reads no home.",
			inputSchema: {
				name: z.string().optional().describe("Guide name, e.g. 'vome-access' or 'home-assistant-best-practices'."),
				file: z
					.string()
					.optional()
					.describe("A file in the guide (e.g. 'references/scenes.md'), optionally with '#section'.")
			},
			annotations: { readOnlyHint: true, openWorldHint: false }
		},
		async ({ name, file }) =>
			runTool(ctx.logger, "ha_get_guide", async () => {
				if (!name?.trim() && !file?.trim()) return textResult(guideIndex());
				const found = lookupGuide(name, file);
				if (!found.ok) return errorResult(found.message);
				const others =
					found.path === "SKILL.md" && !found.anchor
						? Object.keys(found.guide.files).filter((p) => p !== "SKILL.md" && p !== "LICENSE")
						: [];
				const footer =
					others.length > 0
						? `\n\n---\nFiles in this guide (ha_get_guide name="${found.guide.name}" file="<file>"): ${others.join(", ")}`
						: "";
				return textResult(`${found.text}${footer}`);
			})
	);
}

interface PromptSpec {
	name: string;
	title: string;
	description: string;
	argument: string;
	ask: (request: string | undefined) => string;
	/** [guide, file] embedded in full after the ask. */
	embed: Array<[string, string]>;
}

const PROMPTS: readonly PromptSpec[] = [
	{
		name: "build-automation",
		title: "Build or change an automation",
		description: "Build or change a Home Assistant automation or script the best-practice way, then prove it works.",
		argument: "What the automation should do, in your words.",
		ask: (request) =>
			`Build or change a Home Assistant automation${request ? `: ${request}` : ". Ask me what it should do."}\n\n` +
			"Follow the two guides below. Check every entity id first, save with ha_set_automation (or ha_set_script), " +
			"fix the best_practice warnings the save returns, then show me it works with a trace.",
		embed: [
			["vome-safe-changes", "SKILL.md"],
			["home-assistant-best-practices", "SKILL.md"]
		]
	},
	{
		name: "build-dashboard",
		title: "Build or change a dashboard",
		description: "Build or change a Lovelace dashboard with the dashboard guide, and check the saved result.",
		argument: "What the dashboard should show, and for whom.",
		ask: (request) =>
			`Build or change a Home Assistant dashboard${request ? `: ${request}` : ". Ask me what it should show."}\n\n` +
			"Follow the guides below. Read the current dashboard first (ha_get_dashboard), show me the plan before " +
			"saving, save with ha_save_dashboard and fix its best_practice warnings.",
		embed: [
			["vome-safe-changes", "SKILL.md"],
			["home-assistant-best-practices", "references/dashboard-guide.md"]
		]
	},
	{
		name: "change-esphome-device",
		title: "Change an ESPHome device",
		description: "Edit, validate, flash and verify an ESPHome device over the Vome relay.",
		argument: "Which device, and what to change.",
		ask: (request) =>
			`Change an ESPHome device${request ? `: ${request}` : ". Ask me which device and what to change."}\n\n` +
			"Follow the guide below. Validate before flashing, and tell me before you flash, since the device restarts.",
		embed: [["vome-esphome", "SKILL.md"]]
	},
	{
		name: "change-node-red-flow",
		title: "Change a Node-RED flow",
		description: "Read and change one Node-RED tab without disturbing the others.",
		argument: "Which flow, and what it should do.",
		ask: (request) =>
			`Change a Node-RED flow${request ? `: ${request}` : ". Ask me which flow and what it should do."}\n\n` +
			"Follow the guide below.",
		embed: [["vome-node-red", "SKILL.md"]]
	},
	{
		name: "vome-refused",
		title: "A call was refused",
		description: "Explain a Vome refusal: what was blocked and which permission on the key would allow it.",
		argument: "The refusal text, if you have it.",
		ask: (request) =>
			"A call to my home was refused" +
			(request ? `:\n\n${request}\n\n` : ".\n\n") +
			"Using the guide below, tell me what was blocked and which permission on my Vome key would allow it. " +
			"Do not try another way round it.",
		embed: [["vome-access", "SKILL.md"]]
	}
];

/** Prompt names, for tests and the README. */
export const PROMPT_NAMES = PROMPTS.map((prompt) => prompt.name);

/**
 * The guides as MCP resources (one per file, `skill://<guide>/<path>`, plus
 * `skill://<guide>/_manifest` listing a guide's files as FastMCP's skills do)
 * and the workflow prompts. Registered beside the tools by both entry points.
 * The MCP SDK in use (1.32) has no Skills extension (`skills/list`), so
 * skills-aware clients find them by the `skill://` URIs and everyone else by
 * ha_get_guide.
 */
export function registerGuidance(server: McpServer): void {
	for (const guide of listGuides()) {
		for (const [path, text] of Object.entries(guide.files)) {
			const uri = guideUri(guide.name, path);
			server.registerResource(
				`${guide.name}/${path}`,
				uri,
				{
					title: path === "SKILL.md" ? `${guide.name} guide` : `${guide.name}: ${path}`,
					description: path === "SKILL.md" ? guide.summary : `Part of the ${guide.name} guide.`,
					mimeType: mimeTypeFor(path)
				},
				async () => ({ contents: [{ uri, mimeType: mimeTypeFor(path), text }] })
			);
		}
		const manifestUri = guideUri(guide.name, "_manifest");
		const manifest = JSON.stringify(
			{
				skill: guide.name,
				source: guide.source,
				description: guide.description,
				files: Object.entries(guide.files).map(([path, text]) => ({ path, size: Buffer.byteLength(text) }))
			},
			null,
			2
		);
		server.registerResource(
			`${guide.name}/_manifest`,
			manifestUri,
			{ title: `${guide.name} files`, description: `The files in the ${guide.name} guide.`, mimeType: "application/json" },
			async () => ({ contents: [{ uri: manifestUri, mimeType: "application/json", text: manifest }] })
		);
	}

	for (const prompt of PROMPTS) {
		server.registerPrompt(
			prompt.name,
			{
				title: prompt.title,
				description: prompt.description,
				argsSchema: { request: z.string().optional().describe(prompt.argument) }
			},
			async ({ request }): Promise<GetPromptResult> => ({
				description: prompt.description,
				messages: [
					{ role: "user", content: { type: "text", text: prompt.ask(request?.trim() || undefined) } },
					...prompt.embed.map(([name, path]) => {
						const text = findGuide(name)?.files[path] ?? "";
						return {
							role: "user" as const,
							content: {
								type: "resource" as const,
								resource: { uri: guideUri(name, path), mimeType: mimeTypeFor(path), text }
							}
						};
					})
				]
			})
		);
	}
}

/**
 * The best-practice part of a save's reply: nothing when the config is clean,
 * otherwise `best_practice: { warnings, note }`. Reads the home's states only
 * when the config names entities, to say which of them do not exist; a failed
 * read just skips that check. Never throws, never blocks a save.
 */
export async function bestPracticeReply(
	ctx: ToolContext,
	kind: LintKind,
	config: Record<string, unknown>,
	saved: boolean
): Promise<Record<string, unknown>> {
	try {
		let known: Set<string> | undefined;
		if (entityIdsIn(kind, config).length > 0) {
			try {
				known = new Set((await ctx.rest.getStates()).map((state) => state.entity_id));
			} catch {
				known = undefined;
			}
		}
		const warnings = lintConfig(kind, config, { knownEntities: known });
		if (warnings.length === 0) return saved ? {} : { best_practice: { warnings: [] } };
		return {
			best_practice: {
				warnings: warnings.slice(0, MAX_WARNINGS),
				...(warnings.length > MAX_WARNINGS ? { more: warnings.length - MAX_WARNINGS } : {}),
				note:
					(saved ? "Saved anyway: these are advice, not errors. " : "Not saved (check_only). ") +
					"Fix them or tell the user why not; ha_get_guide file=<guide> explains each."
			}
		};
	} catch {
		return {};
	}
}
