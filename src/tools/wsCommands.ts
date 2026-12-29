import { REDACTED, carriesRedaction, redactReply } from "../ha/redact.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	BARE_READ_COMMANDS,
	PORTAL_SENSITIVE_DOMAINS,
	WS_TYPE,
	evaluateWsCommand,
	inferWsScope,
	isDeniedWsCommand,
	type WsScope
} from "../ha/wsPolicy.js";
import { CURATED_WS_COMMANDS } from "../ha/wsCatalogue.js";
import { errorResult, jsonResult, paginate, runTool, toErrorMessage, type ToolContext } from "./helpers.js";

/**
 * Any Home Assistant WebSocket command, and the list of the ones a home
 * accepts.
 *
 * Named tools are what agents use reliably; this is the way to the rest of
 * Home Assistant's WebSocket API without waiting for one. Through Vome the
 * portal classifies every command and refuses on its own: reads need
 * ha:read, anything that changes the home needs ha:config,
 * a sensitive device's namespace (camera/…) needs that device's tick, and
 * auth/ and debug_console/ are refused to every key.
 */

/** What a write tool's description says about who allows it. */
export const CONFIGURE_NOTE =
	"Needs ha:config on this home: the owner sets the key to 'Control + automations' or more for " +
	"it on vome.io, and a refusal names the key and what to change. A direct connection needs " +
	"HA_ALLOW_WRITE=true and HA_ALLOW_CONFIG_WRITE=true instead.";

/** What a device-control tool's description says about who allows it. */
export const CONTROL_NOTE =
	"Needs ha:write on this home: the owner sets the key to 'Control' or more for it on vome.io. " +
	"Locks, alarms, covers, valves and cameras also need their own tick under 'Also allow " +
	"sensitive devices'. A direct connection needs HA_ALLOW_WRITE=true.";

export const LIST_COMMAND = "vomesync/ws_commands/list";

export interface WsCommandRow {
	type: string;
	scope: WsScope | "refused";
	note?: string;
}

/** One catalogue row, marked as the portal would treat it. */
export function describeWsCommand(type: string, denyDomains: readonly string[], note?: string): WsCommandRow {
	if (isDeniedWsCommand(type)) {
		return { type, scope: "refused", note: "Never available through Vome: it would issue a credential or run code." };
	}
	if (!WS_TYPE.test(type) && !BARE_READ_COMMANDS.has(type)) {
		return {
			type,
			scope: "refused",
			note: "Not sent by ha_ws_command: call services with ha_call_service and read states with ha_get_state, where the device rules apply."
		};
	}
	const namespace = type.split("/", 1)[0]!;
	const sensitive = denyDomains.includes(namespace) || PORTAL_SENSITIVE_DOMAINS.includes(namespace);
	const extra = sensitive ? `Also needs the ${namespace} tick under Sensitive devices.` : undefined;
	const text = [note, extra].filter(Boolean).join(" ");
	return { type, scope: inferWsScope(type), ...(text ? { note: text } : {}) };
}

export function registerWsCommandTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_ws_command",
		{
			title: "Send a WebSocket command",
			description:
				"Send one Home Assistant WebSocket command by type, with its fields, and return the result. " +
				"For what no named tool covers yet; prefer a named tool when there is one. Find the " +
				"commands this home accepts with ha_list_ws_commands.\n\n" +
				"The owner controls this per key on vome.io. Reading commands (…/list, …/get) need " +
				"'See' (ha:read); any command that changes something, and any command Vome does not " +
				"recognise as a read, needs 'Control + automations' (ha:config) on that home. A sensitive device's namespace " +
				"(camera/…) also needs that device's tick, and auth/ and debug_console/ are refused to " +
				"every key. A refusal says which tick to change. Services are not sent this way: use " +
				"ha_call_service. Through Vome it reaches the home over its relay with no port open, and " +
				"every command is in the home's audit log. A direct connection " +
				"applies the same rules with HA_ALLOW_WRITE / HA_ALLOW_CONFIG_WRITE / HA_DENY_DOMAINS. " +
				"Passwords, tokens and keys in a reply are shown as \"[redacted]\".",
			inputSchema: {
				type: z.string().describe("Command type, e.g. 'config/floor_registry/list' or 'zone/create'."),
				fields: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("The command's other fields, e.g. { name: 'Office', latitude: 59.3, longitude: 18.0, radius: 50 }.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ type, fields }) =>
			runTool(ctx.logger, "ha_ws_command", async () => {
				const extra = { ...(fields ?? {}) };
				delete extra.id;
				delete extra.type;
				const command = { type, ...extra };
				const decision = evaluateWsCommand(type, command, ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				if (decision.scope === "write" && carriesRedaction(command)) {
					return errorResult(
						`This would save "${REDACTED}" in place of a password or key that was hidden from an earlier reply. ` +
							"Leave that field out, or send the real value."
					);
				}
				const { value, redacted } = redactReply(type, await ctx.rest.sendWsCommand(command));
				return jsonResult({
					type,
					scope: decision.scope,
					result: value,
					...(redacted.length ? { redacted, note: "Passwords, tokens and keys are not shown." } : {})
				});
			})
	);

	server.registerTool(
		"ha_list_ws_commands",
		{
			title: "List WebSocket commands",
			description:
				"List the WebSocket commands this home accepts, each marked read or write as Vome " +
				"classifies it: a write needs ha:config on the home ('Control + automations', which the " +
				"owner sets per key on vome.io). The list comes from the home itself when the Vome integration is " +
				"installed; otherwise it is a curated list of well-known Core commands, and the home " +
				"may have more. Filter by namespace ('zone', 'config/device_registry') or by text.",
			inputSchema: {
				namespace: z
					.string()
					.optional()
					.describe("Only commands starting with this, e.g. 'zone' or 'config/entity_registry'."),
				contains: z.string().optional().describe("Only commands whose type contains this text."),
				offset: z.number().int().min(0).optional().describe("Skip this many (for the next page)."),
				limit: z.number().int().min(1).max(500).optional().describe("At most this many (default 200).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ namespace, contains, offset, limit }) =>
			runTool(ctx.logger, "ha_list_ws_commands", async () => {
				let types: string[];
				let source: "home" | "curated";
				let fallbackReason: string | undefined;
				try {
					const reply = await ctx.rest.sendWsCommand<{ commands?: unknown }>({ type: LIST_COMMAND });
					const listed = Array.isArray(reply?.commands) ? reply.commands.filter((c): c is string => typeof c === "string") : [];
					if (listed.length === 0) {
						throw new Error("the home answered with no commands");
					}
					types = listed;
					source = "home";
				} catch (error) {
					types = Object.keys(CURATED_WS_COMMANDS);
					source = "curated";
					fallbackReason = toErrorMessage(error).slice(0, 300);
				}
				const prefix = namespace?.replace(/\/+$/, "");
				const needle = contains?.toLowerCase();
				const deny = ctx.instances.currentSafety().denyDomains;
				const rows = types
					.filter((t) => !prefix || t === prefix || t.startsWith(`${prefix}/`))
					.filter((t) => !needle || t.toLowerCase().includes(needle))
					.sort()
					.map((t) => describeWsCommand(t, deny, source === "curated" ? CURATED_WS_COMMANDS[t] : undefined));
				const page = paginate(rows, { offset, limit: limit ?? 200, cap: 500 });
				return jsonResult({
					source,
					...(source === "curated"
						? {
								note:
									"A curated list of well-known Core commands: this home did not list its own " +
									"(the Vome integration adds vomesync/ws_commands/list). It may accept more.",
								reason: fallbackReason
							}
						: {}),
					...page,
					commands: page.items,
					items: undefined,
					hint: "Send one with ha_ws_command. 'write' needs ha:config; 'refused' is never sent."
				});
			})
	);
}
