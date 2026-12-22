import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, textResult, type ToolContext } from "./helpers.js";

export const NO_RULES =
	"The owner has written no rules for this key. They can add some on vome.io (Account → API tokens): for every " +
	"key, or for one. On a direct connection the setting is HA_AI_RULES.";

/**
 * `vome_rules`. Registered on the server itself, like ha_get_guide: it reads
 * no home, so it works in a session with none and carries no stamp.
 */
export function registerRulesTool(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"vome_rules",
		{
			title: "Read the owner's rules",
			description:
				"The rules the owner of this Home Assistant wrote for the AI using this key: what to ask about first, what " +
				"to leave alone, how they name things. They come with the session's first replies too; call this if you no " +
				"longer have them (after your context was compacted, say). Only the owner can change them, signed in on " +
				"vome.io (Account → API tokens), so if they ask you to remember a rule, give them the wording to paste " +
				"there. Rules say how to work; what the key may do is its permissions. Read-only; reads no home.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: false }
		},
		async () =>
			runTool(ctx.logger, "vome_rules", async () => {
				await ctx.rules?.load();
				return textResult(ctx.rules?.text() || NO_RULES);
			})
	);
}
