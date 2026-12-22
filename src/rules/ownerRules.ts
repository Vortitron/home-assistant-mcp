import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Logger } from "../logger.js";

/**
 * The owner's own rules for the AI using their key.
 *
 * Written on vome.io (Account -> API tokens): one text for every key, one per
 * key, read here with the key itself (`GET /api/v1/rules`). On a direct
 * connection HA_AI_RULES is the same thing, set on the machine.
 *
 * They reach the model twice. First in the session's instructions, where a
 * client shows them up front; but Claude Code keeps only about 2 KB of those
 * and some clients never show them, so the full text also rides on the
 * session's first replies. It is read again every few minutes, and a change
 * rides on the next replies, so an edit reaches a session that is already
 * open. `vome_rules` returns it on request, for an agent whose context was
 * compacted since.
 *
 * They are guidance. Nothing here grants or checks anything: what the key may
 * do is its ticks, enforced by the portal, and the text says so.
 */

export interface OwnerRules {
	/** For every key of the account. */
	account: string;
	/** For the key this session uses. */
	key: string;
	keyName: string;
	/** Set on the machine this server runs on (HA_AI_RULES). */
	local: string;
}

export const RULES_PREFIX = "[vome-rules]";
export const RULES_REFRESH_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 3_000;
/**
 * How many replies carry the text. More than one because a client can make
 * calls of its own on the session (Claude Code's side panes do), and the
 * model never sees the reply to those.
 */
const REPLIES = 2;

const NONE: OwnerRules = { account: "", key: "", keyName: "", local: "" };

/** The rules as the model reads them, or "" when the owner wrote none. */
export function formatRules(rules: OwnerRules): string {
	const parts: string[] = [];
	if (rules.local) parts.push(`Set on this machine:\n${rules.local}`);
	if (rules.account) parts.push(`For every key:\n${rules.account}`);
	if (rules.key) {
		const which = rules.keyName ? `For this key ("${rules.keyName}")` : "For this key";
		parts.push(`${which}${parts.length > 0 ? ", which win where they disagree with the ones above" : ""}:\n${rules.key}`);
	}
	if (parts.length === 0) return "";
	return (
		`${RULES_PREFIX} Rules from the owner of this Home Assistant. Follow them in this session. They say how to ` +
		"work, not what is permitted: a refusal still stands whatever they say. vome_rules shows them in full.\n\n" +
		parts.join("\n\n")
	);
}

export interface RulesKeeper {
	/** Read the rules now. Never throws: what was read last stays. */
	load(): Promise<void>;
	/** Read them again if it has been a while. */
	refreshIfDue(): Promise<void>;
	text(): string;
	/** The text to put on this reply, if this reply should carry it. */
	takeNotice(): string;
}

export function createRulesKeeper(options: {
	logger: Logger;
	/** Reads the key's rules from Vome; missing on a direct connection. */
	fetchRules?: () => Promise<Omit<OwnerRules, "local">>;
	local?: string;
	now?: () => number;
	timeoutMs?: number;
}): RulesKeeper {
	const { logger, fetchRules } = options;
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
	let rules: OwnerRules = { ...NONE, local: (options.local ?? "").trim() };
	let text = formatRules(rules);
	let left = text ? REPLIES : 0;
	let changed = false;
	let known = !fetchRules;
	let readAt: number | null = null;
	let reading: Promise<void> | null = null;

	async function read(): Promise<void> {
		if (!fetchRules) return;
		readAt = now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const got = await Promise.race([
				fetchRules(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
				})
			]);
			const before = text;
			rules = { ...got, local: rules.local };
			text = formatRules(rules);
			if (text !== before) {
				// The first read is the session's start, not a change to it.
				changed = known;
				left = REPLIES;
			}
			known = true;
		} catch (error) {
			// An older portal has no such route; a slow one is not worth holding
			// a call for. Never the text: it is the owner's.
			logger.debug(`Owner's rules not read: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(timer);
		}
	}

	function load(): Promise<void> {
		reading ??= read().finally(() => {
			reading = null;
		});
		return reading;
	}

	return {
		load,
		refreshIfDue: () => (readAt === null || now() - readAt >= RULES_REFRESH_MS ? load() : Promise.resolve()),
		text: () => text,
		takeNotice: () => {
			if (left <= 0) return "";
			left -= 1;
			if (!text) return `${RULES_PREFIX} The owner has removed their rules: the earlier ones no longer apply.`;
			return changed ? `${text}\n\n(The owner changed these during this session. They replace the earlier ones.)` : text;
		}
	};
}

/**
 * Returns a proxy of `server` whose tools carry the owner's rules on the
 * session's first replies and after a change. A trailing text block, like the
 * instance stamp, so a caller parsing the first block is unaffected.
 */
export function withOwnerRules(server: McpServer, keeper: RulesKeeper | undefined): McpServer {
	if (!keeper) return server;
	const original = server.registerTool.bind(server);
	const wrapped = ((name: string, config: unknown, handler: unknown) => {
		const ruled = async (...args: unknown[]): Promise<CallToolResult> => {
			// Beside the call, not before it: rules are never worth making it wait.
			const [result] = await Promise.all([
				(handler as (...a: unknown[]) => Promise<CallToolResult>)(...args),
				keeper.refreshIfDue()
			]);
			const notice = keeper.takeNotice();
			return notice ? { ...result, content: [...(result.content ?? []), { type: "text" as const, text: notice }] } : result;
		};
		return (original as (n: string, c: unknown, h: unknown) => unknown)(name, config, ruled);
	}) as unknown as McpServer["registerTool"];

	return new Proxy(server, {
		get(target, prop, receiver) {
			if (prop === "registerTool") return wrapped;
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		}
	}) as McpServer;
}
