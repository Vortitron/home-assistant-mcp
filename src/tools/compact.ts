import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MAX_TOOL_INPUT_ELEMENTS } from "../version.js";
import { errorResult, textResult } from "./helpers.js";
import { registerAllTools } from "./index.js";
import type { ToolContext } from "./helpers.js";

/**
 * Compact mode: three tools in place of the full list.
 *
 * The full list is about 190 tools and 60,000 tokens of definitions. A client
 * that loads tools on demand never notices; one that sends the whole list with
 * every request pays for it each time, and a small local model may not fit it
 * at all. In compact mode the client sees a search and two ways to run what it
 * finds. It is opt-in (`?tools=compact` on the hosted URL, MCP_TOOLS=compact
 * for a copy you run), because a client that does load on demand is better off
 * with the real names.
 *
 * Nothing about a tool changes. The same handlers run, behind the same
 * wrappers (home stamp, owner's rules, usage count), and the portal checks the
 * key exactly as before.
 *
 * There are two ways to run a tool, not one, because a client asks its user to
 * approve by tool: with a single one, "always allow" for reading a sensor
 * would also allow deleting a dashboard. The read one refuses anything that is
 * not marked read-only.
 */

export const FIND_TOOL = "ha_find_tools";
export const READ_TOOL = "ha_use_read_tool";
export const CHANGE_TOOL = "ha_use_change_tool";

export const COMPACT_INSTRUCTIONS =
	`This session lists its tools in compact form. Every other tool named here or in a reply (ha_…, esphome_…, ` +
	`nodered_…, vome…) is reached through three: ${FIND_TOOL} finds a tool and its parameters, ${READ_TOOL} runs one ` +
	`that only reads, ${CHANGE_TOOL} runs one that changes something.`;

/** How many tools a search describes in full, and how many more it only names. */
const DEFAULT_LIMIT = 4;
const MAX_LIMIT = 12;
const ALSO = 10;

interface ToolConfig {
	title?: string;
	description?: string;
	inputSchema?: z.ZodRawShape;
	annotations?: ToolAnnotations;
}

export interface CollectedTool {
	name: string;
	config: ToolConfig;
	handler: (...args: unknown[]) => Promise<CallToolResult>;
}

/** A stand-in for `server` that keeps the tools registered on it instead of listing them. */
export function collectTools(server: McpServer): { server: McpServer; tools: Map<string, CollectedTool> } {
	const tools = new Map<string, CollectedTool>();
	const registerTool = (name: string, config: ToolConfig, handler: CollectedTool["handler"]): void => {
		tools.set(name, { name, config, handler });
	};
	return {
		tools,
		server: new Proxy(server, {
			get(target, prop, receiver) {
				if (prop === "registerTool") return registerTool;
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			}
		}) as McpServer
	};
}

const isReadOnly = (tool: CollectedTool): boolean => tool.config.annotations?.readOnlyHint === true;

/** Words that say nothing about which tool is meant. */
const STOP_WORDS = new Set(
	("a an and any are at be by can do does for from get has have how i in is it its me my of on or please " +
		"show tell that the there this to up want what when which who why will with you your home assistant").split(" ")
);

/**
 * What a request does, and the words tool names use for it. They only break a
 * tie between tools for the same thing: "edit automation" is about automations
 * first, or it finds every tool with "edit" in its name.
 */
const EDIT = ["set", "save", "edit", "update"];
const MAKE = ["create", "set", "save", "add"];
const READ = ["get", "list", "read"];
const REMOVE = ["delete", "remove"];
const VERBS: Record<string, string[]> = {
	add: MAKE,
	build: MAKE,
	change: EDIT,
	create: MAKE,
	delete: REMOVE,
	edit: EDIT,
	get: READ,
	list: ["list", "get"],
	make: MAKE,
	modify: EDIT,
	new: MAKE,
	read: READ,
	remove: REMOVE,
	rename: ["update"],
	save: EDIT,
	see: READ,
	set: EDIT,
	update: EDIT,
	view: READ,
	write: ["write", "set", "save"]
};
const VERB_WEIGHT = 2;

/** What people call things, where the tools call them something else. */
const SYNONYMS: Record<string, string[]> = {
	app: ["addon"],
	"add-on": ["addon"],
	card: ["dashboard"],
	failover: ["chap"],
	graph: ["history", "statistics"],
	integration: ["config", "entry"],
	lovelace: ["dashboard"],
	marketplace: ["hacs"],
	picture: ["image", "screenshot"],
	photo: ["image"],
	room: ["area"],
	server: ["instance"],
	zigbee: ["radio"],
	zwave: ["radio"],
	"z-wave": ["radio"],
	thread: ["radio"]
};

/**
 * Words a request uses for a tool whose name and description do not say them,
 * or say them no louder than a dozen others do. Counted like its title.
 */
const KEYWORDS: Record<string, string> = {
	ha_call_service:
		"turn on off toggle switch light lamp dim brightness colour color fan heating thermostat temperature climate " +
		"cover blind open close lock unlock play pause volume media vacuum press button run script scene notify restart reload control device",
	ha_list_entities: "sensor light switch which find search current state status open on off",
	ha_get_state: "sensor value current temperature status is now attribute",
	ha_get_history: "past yesterday earlier graph when last over time",
	ha_get_logbook: "happened yesterday night event who triggered",
	ha_get_trace: "why not run ran fail debug automation",
	ha_list_traces: "why not run ran fail debug automation",
	ha_save_dashboard: "card view edit change dashboard",
	ha_supervisor_api: "addon app install start stop restart host update",
	ha_list_config_entries: "integration installed",
	ha_edit_config_file: "yaml configuration.yaml package",
	ha_config_flow: "integration install set up setup connect new",
	vome_list_changes: "recent history log edited undo",
	ha_list_people: "who lives resident family",
	ha_read_config_file: "yaml secrets.yaml configuration.yaml package",
	vome_health_check: "slow wrong problem broken battery unavailable",
	vome_health_report: "slow wrong problem broken battery unavailable",
	vomehome_chap_switch: "take over takeover standby failover",
	vomehome_create_guest_link: "share access friend visitor",
	vomehome_use_instance: "switch change home house server instance"
};

/**
 * Named in every search reply: most requests about a home end at one of these,
 * however they are worded ("is the front door locked").
 */
const EVERYDAY =
	"ha_list_entities (find devices and their states), ha_get_state (one entity), ha_call_service (control a device, " +
	"run a script or scene, restart), ha_get_history (past states)";

function stem(word: string): string {
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	return word.length > 3 && word.endsWith("s") && !/(ss|us|is)$/.test(word) ? word.slice(0, -1) : word;
}

function words(text: string): string[] {
	return (text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).map(stem);
}

interface Indexed {
	tool: CollectedTool;
	name: Set<string>;
	title: Set<string>;
	description: Set<string>;
	keywords: Set<string>;
}

/** Ranks the tools for a request in plain words, best first. */
export function createToolSearch(tools: Map<string, CollectedTool>): (query: string) => CollectedTool[] {
	const index: Indexed[] = [...tools.values()].map((tool) => ({
		tool,
		name: new Set(words(tool.name.replace(/_/g, " "))),
		title: new Set(words(tool.config.title ?? "")),
		description: new Set(words(tool.config.description ?? "")),
		keywords: new Set(words(KEYWORDS[tool.name] ?? ""))
	}));
	// A word in half the descriptions says little; one in two of them, a lot.
	const rarity = (word: string): number => {
		const having = index.filter((t) => [t.name, t.title, t.description, t.keywords].some((set) => set.has(word))).length;
		return having === 0 ? 0 : Math.log(1 + index.length / having);
	};
	return (query) => {
		const terms = new Map<string, number>();
		const verbs = new Set<string>();
		for (const raw of words(query.replace(/_/g, " "))) {
			for (const verb of VERBS[raw] ?? []) verbs.add(verb);
			if (VERBS[raw] || STOP_WORDS.has(raw)) continue;
			terms.set(raw, 1);
			for (const word of SYNONYMS[raw] ?? []) terms.set(word, Math.max(terms.get(word) ?? 0, 0.8));
		}
		const weights = [...terms].map(([word, weight]) => [word, weight * rarity(word)] as const);
		return index
			.map((entry) => {
				let score = 0;
				for (const [word, weight] of weights) {
					if (entry.name.has(word)) score += 4 * weight;
					if (entry.title.has(word)) score += 2 * weight;
					if (entry.keywords.has(word)) score += 3 * weight;
					if (entry.description.has(word)) score += weight;
				}
				// Only between tools that match something, unless the verb is all there is.
				if ((score > 0 || weights.length === 0) && [...verbs].some((verb) => entry.name.has(verb))) score += VERB_WEIGHT;
				return { tool: entry.tool, score };
			})
			.filter((hit) => hit.score > 0)
			.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
			.map((hit) => hit.tool);
	};
}

const runWith = (tool: CollectedTool): string => (isReadOnly(tool) ? READ_TOOL : CHANGE_TOOL);

function describe(tool: CollectedTool): string {
	const schema = z.toJSONSchema(z.object(tool.config.inputSchema ?? {}), { io: "input", unrepresentable: "any" });
	const { properties, required } = schema as { properties?: unknown; required?: string[] };
	return (
		`## ${tool.name} (run with ${runWith(tool)})\n${tool.config.description ?? tool.config.title ?? ""}\n` +
		`Arguments: ${JSON.stringify(properties ?? {})}\nRequired: ${required?.length ? required.join(", ") : "none"}`
	);
}

/** Every name, grouped by what runs it: short enough to send whole. */
function nameIndex(tools: Map<string, CollectedTool>): string {
	const names = (readOnly: boolean): string =>
		[...tools.values()]
			.filter((tool) => isReadOnly(tool) === readOnly)
			.map((tool) => tool.name)
			.sort()
			.join(", ");
	return (
		`${tools.size} tools. Search with a few words, or ask for names, to see what one does and its arguments.\n\n` +
		`Only read (${READ_TOOL}): ${names(true)}\n\nChange something (${CHANGE_TOOL}): ${names(false)}`
	);
}

/** True when a value holds more than `limit` array items and object members. */
function tooManyElements(value: unknown, limit: number): boolean {
	let count = 0;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const next = stack.pop();
		if (!next || typeof next !== "object") continue;
		const items: unknown[] = Array.isArray(next) ? next : Object.values(next);
		count += items.length;
		if (count > limit) return true;
		for (const item of items) stack.push(item);
	}
	return false;
}

/**
 * The arguments as the tool will get them, or what is wrong with them. The SDK
 * does this for a listed tool; here it only sees an open object. An argument
 * the tool does not have is refused rather than dropped, because a client can
 * no longer catch it against the tool's own schema: a misspelt `check_only`
 * must not turn into a save.
 */
async function checkArguments(
	tool: CollectedTool,
	given: unknown
): Promise<{ ok: true; args: Record<string, unknown> } | { ok: false; message: string }> {
	let args: unknown = given ?? {};
	if (typeof args === "string") {
		// Smaller models often send an object as its JSON text.
		try {
			args = JSON.parse(args) as unknown;
		} catch {
			return { ok: false, message: `'arguments' for ${tool.name} is text that is not JSON. Send an object.` };
		}
	}
	if (tooManyElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
		return { ok: false, message: `The arguments for ${tool.name} hold more than ${MAX_TOOL_INPUT_ELEMENTS} elements.` };
	}
	const parsed = await z.strictObject(tool.config.inputSchema ?? {}).safeParseAsync(args);
	if (parsed.success) return { ok: true, args: parsed.data };
	const problems = parsed.error.issues
		.slice(0, 5)
		.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
	return {
		ok: false,
		message: `Nothing was run: the arguments do not fit ${tool.name}. ${problems.join("; ")}\n\n${describe(tool)}`
	};
}

/**
 * Registers the three tools on `server`. `counted` is the same server with the
 * usage count on it: the search is counted under its own name, and a tool run
 * through the other two under the tool's, which its own handler already does.
 */
export function registerCompactTools(
	server: McpServer,
	tools: Map<string, CollectedTool>,
	counted: McpServer = server
): void {
	const search = createToolSearch(tools);

	function unknownTool(name: string): CallToolResult {
		const close = search(name).slice(0, 5);
		return errorResult(
			`There is no tool '${name}'. Nothing was run. ` +
				(close.length > 0 ? `Close to it: ${close.map((t) => t.name).join(", ")}. ` : "") +
				`Find one with ${FIND_TOOL}.`
		);
	}

	counted.registerTool(
		FIND_TOOL,
		{
			title: "Find a tool",
			description:
				`Find the tool for a task in Home Assistant, ESPHome, Node-RED or Vome (${tools.size} tools). Give 'query' ` +
				"in a few words, or 'names' for tools you know. Returns what each does, its arguments and how to run it. " +
				"With neither: every name.",
			inputSchema: {
				query: z.string().optional().describe("e.g. 'edit automation', 'sensor history'."),
				names: z.array(z.string()).max(MAX_LIMIT).optional().describe("Exact tool names."),
				limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Tools to describe (default ${DEFAULT_LIMIT}).`)
			},
			annotations: { readOnlyHint: true, openWorldHint: false }
		},
		async ({ query, names, limit }) => {
			if (names?.length) {
				const missing = names.filter((name) => !tools.has(name));
				const found = names.flatMap((name) => tools.get(name) ?? []);
				if (found.length === 0) return unknownTool(missing[0] as string);
				const note = missing.length > 0 ? `\n\nNo such tool: ${missing.join(", ")}.` : "";
				return textResult(found.map(describe).join("\n\n") + note);
			}
			const wanted = query?.trim() ?? "";
			if (!wanted) return textResult(nameIndex(tools));
			const exact = tools.get(wanted);
			if (exact) return textResult(describe(exact));
			const hits = search(wanted);
			if (hits.length === 0) {
				return textResult(`No tool matches '${wanted}'. For everyday use: ${EVERYDAY}.\n\n${nameIndex(tools)}`);
			}
			const shown = hits.slice(0, limit ?? DEFAULT_LIMIT);
			const also = hits.slice(shown.length, shown.length + ALSO);
			return textResult(
				shown.map(describe).join("\n\n") +
					(also.length > 0 ? `\n\nAlso possible: ${also.map((tool) => tool.name).join(", ")}.` : "") +
					`\n\nFor everyday use: ${EVERYDAY}.`
			);
		}
	);

	const inputSchema = {
		name: z.string().describe(`Tool name from ${FIND_TOOL}.`),
		arguments: z
			.union([z.record(z.string(), z.unknown()), z.string()])
			.optional()
			.describe("That tool's arguments, as an object.")
	};

	async function run(name: string, given: unknown, extra: unknown, readOnly: boolean): Promise<CallToolResult> {
		const tool = tools.get(name);
		if (!tool) return unknownTool(name);
		if (readOnly && !isReadOnly(tool)) {
			return errorResult(`Nothing was run: ${name} can change something, so it runs with ${CHANGE_TOOL}.`);
		}
		const checked = await checkArguments(tool, given);
		if (!checked.ok) return errorResult(checked.message);
		// As the SDK calls it: no arguments object for a tool that declares none.
		return tool.config.inputSchema ? tool.handler(checked.args, extra) : tool.handler(extra);
	}

	server.registerTool(
		READ_TOOL,
		{
			title: "Run a tool that only reads",
			description: `Run a read-only tool from ${FIND_TOOL}. Refuses a tool that can change anything.`,
			inputSchema,
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async (input, extra) => run(input.name, input.arguments, extra, true)
	);

	server.registerTool(
		CHANGE_TOOL,
		{
			title: "Run a tool that changes something",
			description: `Run a tool from ${FIND_TOOL} that controls devices, edits or deletes. Read its description first.`,
			inputSchema,
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async (input, extra) => run(input.name, input.arguments, extra, false)
	);
}

/** Registers the tools the way this session asked for them: all of them, or the compact three. */
export function registerTools(
	server: McpServer,
	ctx: ToolContext,
	options: { compact?: boolean; count?: (server: McpServer) => McpServer } = {}
): void {
	const count = options.count ?? ((s: McpServer) => s);
	if (!options.compact) {
		registerAllTools(count(server), ctx);
		return;
	}
	const collected = collectTools(server);
	registerAllTools(count(collected.server), ctx);
	registerCompactTools(server, collected.tools, count(server));
}

/** What `?tools=` or MCP_TOOLS says: "compact" turns it on, anything else leaves the full list. */
export function wantsCompact(value: string | null | undefined): boolean {
	return value?.trim().toLowerCase() === "compact";
}
