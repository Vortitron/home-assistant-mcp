import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateCodeInstall, evaluateConfigWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, truncate, type ToolContext } from "./helpers.js";

/**
 * The community store: HACS, or from Home Assistant 2026.11 the Marketplace
 * that replaced it in Core. Both are driven over their own WebSocket
 * commands (`hacs/*`, `marketplace/*`) -- there is no REST API and no
 * supported service call for adding a custom repository or installing it.
 * Each call asks `marketplace/info` first and falls back to HACS when Home
 * Assistant doesn't know the command, so the same tools work either side of
 * the upgrade. The tool names keep saying "hacs": clients already use them.
 *
 * Installing a repository runs code from GitHub inside the home, so every
 * mutating tool here is gated the same way as `ha_addon_install_vome`: local
 * write+config guard, then the API key's ha:config scope has the final say
 * server-side (`portal/ha_ws_command.py` classifies both prefixes).
 *
 * The Marketplace also asks the home's admin two things itself: to accept
 * its warning about community code before anything installs, and to connect
 * GitHub before a repository outside its catalogue can be added. Those are
 * the owner's decisions, so these tools explain them rather than make them
 * (there is no tool for `marketplace/warning/accept`).
 *
 * `hacs/repositories/add` reports success even when the add silently failed
 * (HACS dispatches an error *event* instead of a WS error) -- the add tool
 * confirms by re-listing and matching on `full_name` rather than trusting
 * the empty `{}` result.
 */

interface HacsRepositoryRow {
	id: string;
	full_name: string;
	category: string;
	installed: boolean;
	name?: string;
	[key: string]: unknown;
}

/** Rows returned by ha_hacs_list_repositories unless the caller asks for more. */
const DEFAULT_REPOSITORY_LIMIT = 100;

/** The first of these keys the row has, so HACS's and the Marketplace's names both work. */
function firstOf(row: Record<string, unknown>, keys: string[]): unknown {
	for (const key of keys) {
		if (row[key] !== undefined && row[key] !== null && row[key] !== "") {
			return row[key];
		}
	}
	return undefined;
}

/**
 * The fields an agent acts on. A raw row carries the description, topics,
 * authors, stars, download counts and more: across a catalogue of thousands
 * that was a 4 MB reply, almost none of which answers "what is installed and
 * what has an update".
 */
export function summariseRepository(row: HacsRepositoryRow): Record<string, unknown> {
	const raw = row as Record<string, unknown>;
	const out: Record<string, unknown> = {
		id: row.id,
		name: row.name ?? row.full_name,
		full_name: row.full_name,
		category: row.category,
		installed: row.installed === true
	};
	const installedVersion = firstOf(raw, ["installed_version", "version_installed"]);
	const availableVersion = firstOf(raw, ["available_version", "latest_version", "version_available"]);
	const pending = firstOf(raw, ["pending_upgrade", "pending_update", "update_available"]);
	if (installedVersion !== undefined) out.installed_version = installedVersion;
	if (availableVersion !== undefined) out.available_version = availableVersion;
	if (pending !== undefined) {
		out.pending_update = pending === true;
	} else if (row.installed === true && installedVersion !== undefined && availableVersion !== undefined) {
		out.pending_update = String(installedVersion) !== String(availableVersion);
	}
	if (typeof raw.custom === "boolean") out.custom = raw.custom;
	if (restartPending(row)) out.restart_required = true;
	return out;
}

/**
 * Whether the store itself says this repository waits for a restart. Both
 * stores put it in the row's status. That is the one sign every version gives:
 * the Marketplace also raised a repair until Home Assistant 2027.1, which
 * replaced it with a notice on the Settings page that only a subscription to
 * `subscribe_system_state` can read.
 */
function restartPending(row: HacsRepositoryRow): boolean {
	return row.status === "pending-restart";
}

function afterInstall(store: Store, row: HacsRepositoryRow): string {
	if (restartPending(row)) {
		return (
			"Restart Home Assistant before using it: the files are in place, but the new code only loads then. " +
			"A restart interrupts the home, so ask first."
		);
	}
	return store === "marketplace"
		? "No restart needed: a new integration can be set up straight away."
		: "If this is a new integration, restart Home Assistant before setting it up.";
}

type Store = "marketplace" | "hacs";

const COMMANDS: Record<Store, Record<"info" | "list" | "repo" | "add" | "install" | "uninstall" | "untrack", string>> = {
	marketplace: {
		info: "marketplace/info",
		list: "marketplace/repositories/list",
		repo: "marketplace/repository/info",
		add: "marketplace/repositories/add",
		install: "marketplace/repository/install",
		uninstall: "marketplace/repository/uninstall",
		untrack: "marketplace/repositories/remove"
	},
	hacs: {
		info: "hacs/info",
		list: "hacs/repositories/list",
		repo: "hacs/repository/info",
		add: "hacs/repositories/add",
		install: "hacs/repository/download",
		uninstall: "hacs/repository/remove",
		untrack: "hacs/repositories/remove"
	}
};

const STORE_NAME: Record<Store, string> = { marketplace: "the Marketplace", hacs: "HACS" };

// What the Marketplace answers with a code, said so the agent can tell the
// owner what to do instead of retrying.
const MARKETPLACE_ERRORS: Array<[RegExp, string]> = [
	[
		/warning_not_accepted/,
		"Nothing can be installed until an admin opens Settings → Marketplace in Home Assistant and accepts " +
			"its warning about community code. That is the owner's decision; ask them to do it, then try again."
	],
	[
		/github_not_connected/,
		"Adding a repository that isn't in the Marketplace's catalogue needs a GitHub account connected in " +
			"Settings → Marketplace (the admin does this once). Catalogue repositories install without it."
	],
	[
		/replaces_built_in/,
		"This repository replaces an integration built into Home Assistant. Install it from Settings → " +
			"Marketplace, where the admin confirms that, rather than through this tool."
	],
	[/github_rate_limited/, "GitHub's rate limit was hit. Try again later, or connect GitHub in Settings → Marketplace."],
	[/not_loaded/, "The Marketplace isn't running on this Home Assistant (disabled, or still starting)."]
];

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isUnknownCommand(error: unknown): boolean {
	return /unknown_command|unknown command/i.test(errorText(error));
}

function explain(error: unknown): Error {
	const text = errorText(error);
	for (const [pattern, message] of MARKETPLACE_ERRORS) {
		if (pattern.test(text)) {
			return new Error(`${message} (${text})`);
		}
	}
	return error instanceof Error ? error : new Error(text);
}

interface StoreSession {
	store: Store;
	info: unknown;
	send<T>(verb: keyof (typeof COMMANDS)["hacs"], params?: Record<string, unknown>): Promise<T>;
}

/** Find out which store this Home Assistant has: the Marketplace (2026.11+) or HACS. */
async function openStore(ctx: ToolContext): Promise<StoreSession> {
	const session = (store: Store, info: unknown): StoreSession => ({
		store,
		info,
		send: async <T>(verb: keyof (typeof COMMANDS)["hacs"], params: Record<string, unknown> = {}) => {
			try {
				return await ctx.ws.sendCommand<T>({ type: COMMANDS[store][verb], ...params });
			} catch (error) {
				throw store === "marketplace" ? explain(error) : error;
			}
		}
	});
	try {
		return session("marketplace", await ctx.ws.sendCommand({ type: COMMANDS.marketplace.info }));
	} catch (error) {
		if (!isUnknownCommand(error)) {
			throw explain(error);
		}
	}
	return session("hacs", await ctx.ws.sendCommand({ type: COMMANDS.hacs.info }));
}

async function listRepositories(store: StoreSession, categories?: string[]): Promise<HacsRepositoryRow[]> {
	const params: Record<string, unknown> = {};
	if (categories && categories.length > 0) {
		params.categories = categories;
	}
	const result = await store.send<unknown>("list", params);
	return Array.isArray(result) ? (result as HacsRepositoryRow[]) : [];
}

/**
 * Resolve a caller-supplied repository reference (an id or "owner/repo") to its row.
 *
 * Never by listing the whole catalogue at once if it can be helped: a home with
 * thousands of known repositories answers that with over 4 MB, more than the
 * VomeHome relay passes in one message. An id asks for that one repository; a
 * name is looked for one category at a time.
 */
async function resolveRepository(store: StoreSession, ref: string): Promise<HacsRepositoryRow | null> {
	const id = ref.trim();
	const needle = id.toLowerCase();
	const matches = (row: HacsRepositoryRow) => String(row.id) === id || (row.full_name ?? "").toLowerCase() === needle;
	if (/^\d+$/.test(id)) {
		try {
			const one = await store.send<unknown>("repo", { repository_id: id });
			if (one && typeof one === "object" && matches(one as HacsRepositoryRow)) {
				return one as HacsRepositoryRow;
			}
		} catch {
			// an older store, or an id it doesn't know: look in the lists
		}
	}
	const info = store.info as { categories?: unknown } | null;
	const categories = Array.isArray(info?.categories) ? (info?.categories as unknown[]).map(String) : [];
	if (categories.length > 0) {
		for (const category of categories) {
			const hit = (await listRepositories(store, [category])).find(matches);
			if (hit) {
				return hit;
			}
		}
		return null;
	}
	return (await listRepositories(store)).find(matches) ?? null;
}

function refuseWrite(ctx: ToolContext): string {
	return ctx.instances.brokered
		? "Refused: community store changes are blocked locally for this instance " +
				"(write/config false in VOMEHOME_INSTANCES). Otherwise the API key decides."
		: "Refused: community store changes need HA_ALLOW_WRITE and HA_ALLOW_CONFIG_WRITE in direct mode.";
}

export function registerHacsTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_hacs_info",
		{
			title: "Community store status",
			description:
				"Which community store this Home Assistant has -- the built-in Marketplace (2026.11 and later) " +
				"or HACS -- and its status: version, whether it has pending background tasks, and for the " +
				"Marketplace whether GitHub is connected and whether the admin has accepted its warning " +
				"(nothing installs until they have). Returns an error if neither is installed.",
			inputSchema: {},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async () =>
			runTool(ctx.logger, "ha_hacs_info", async () => {
				const store = await openStore(ctx);
				const info = store.info && typeof store.info === "object" ? store.info : { info: store.info };
				return jsonResult({ store: store.store, ...(info as Record<string, unknown>) });
			})
	);

	server.registerTool(
		"ha_hacs_list_repositories",
		{
			title: "List community store repositories",
			description:
				"List repositories the community store (the Marketplace, or HACS before 2026.11) knows about. " +
				"By default only INSTALLED ones, trimmed to the useful fields (id, name, full_name, category, " +
				"installed, installed_version, available_version, pending_update, custom): the full catalogue " +
				"is thousands of repositories and came back as megabytes. Pass installed_only=false (or a " +
				"'search') to look through the catalogue too, and full=true for the store's raw rows. " +
				"ha_hacs_download_repository and ha_hacs_remove_repository take an 'owner/repo' name as well " +
				"as an id, so a catalogue repository can be installed without listing it first.",
			inputSchema: {
				categories: z
					.array(z.string())
					.optional()
					.describe("Filter to these categories (e.g. ['integration']). Omit for all."),
				installed_only: z
					.boolean()
					.optional()
					.describe(
						"Only repositories installed in this home. Default true, or false when 'search' is given " +
							"(searching is usually for something to install)."
					),
				search: z
					.string()
					.optional()
					.describe("Case-insensitive substring matched against full_name and name, e.g. 'mushroom'."),
				limit: z
					.number()
					.int()
					.positive()
					.optional()
					.describe(`Maximum repositories to return (default ${DEFAULT_REPOSITORY_LIMIT}).`),
				full: z
					.boolean()
					.optional()
					.describe("Return the store's raw rows instead of the trimmed fields (large: descriptions, topics, ...).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ categories, installed_only, search, limit, full }) =>
			runTool(ctx.logger, "ha_hacs_list_repositories", async () => {
				const store = await openStore(ctx);
				const repositories = await listRepositories(store, categories);
				const needle = search?.trim().toLowerCase() ?? "";
				const installedOnly = installed_only ?? needle.length === 0;
				const matched = repositories.filter(
					(row) =>
						(!installedOnly || row.installed === true) &&
						(!needle ||
							String(row.full_name ?? "").toLowerCase().includes(needle) ||
							String(row.name ?? "").toLowerCase().includes(needle))
				);
				const page = truncate(matched, limit ?? DEFAULT_REPOSITORY_LIMIT);
				const installedCount = repositories.filter((row) => row.installed === true).length;
				const hints: string[] = [];
				if (installedOnly && repositories.length > installedCount) {
					hints.push(
						`${repositories.length - installedCount} repositories the store knows about are not installed and ` +
							"are left out; pass installed_only=false, or a 'search', to see them."
					);
				}
				if (page.truncated) {
					hints.push(`Only the first ${page.returned} of ${page.total} matches are shown; narrow with 'search' or 'categories', or raise 'limit'.`);
				}
				return jsonResult({
					store: store.store,
					total_known: repositories.length,
					installed: installedCount,
					filters: { installed_only: installedOnly, search: search ?? null, categories: categories ?? null },
					count: page.returned,
					matched: page.total,
					truncated: page.truncated,
					...(hints.length > 0 ? { note: hints.join(" ") } : {}),
					repositories: full ? page.items : page.items.map(summariseRepository)
				});
			})
	);

	server.registerTool(
		"ha_hacs_add_repository",
		{
			title: "Add a custom community store repository",
			description:
				"Add a custom repository to the community store (the Marketplace, or HACS before 2026.11) by " +
				"GitHub 'owner/repo' (or its URL) and category ('integration', 'plugin', 'theme', 'template'; " +
				"HACS also takes 'python_script' and 'appdaemon'). This only registers it — call " +
				"ha_hacs_download_repository afterwards to actually install it. Requires ha:config: this is " +
				"how a repository the catalogue doesn't list (a fork, a private project, one not yet in the " +
				"default list) becomes installable at all. A catalogue repository needs no adding.\n\n" +
				"The Marketplace only adds custom repositories once the admin has connected GitHub in " +
				"Settings → Marketplace. HACS reports success even when an add silently failed, so this " +
				"tool confirms by re-listing repositories and checking the new one actually appears. Through Vome it also needs the key's \"Install third-party code\" tick (ha:code), off by default: this puts someone else's code into the home, where it runs with more than any key has. The owner turns it on at vome.io (Account → API tokens); locally HA_ALLOW_CODE.",
			inputSchema: {
				repository: z.string().describe("GitHub 'owner/repo' or its URL, e.g. 'me/my-integration'."),
				category: z
					.string()
					.describe("Category: integration, plugin, theme or template (HACS also python_script, appdaemon).")
			},
			annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
		},
		async ({ repository, category }) =>
			runTool(ctx.logger, "ha_hacs_add_repository", async () => {
				const decision = evaluateCodeInstall(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(refuseWrite(ctx));
				}
				const store = await openStore(ctx);
				const existing = await resolveRepository(store, repository);
				if (existing) {
					return jsonResult({
						added: false,
						already_tracked: true,
						repository: existing,
						next: existing.installed
							? "Already installed."
							: `Call ha_hacs_download_repository with repository_id '${existing.id}' to install it.`
					});
				}
				await store.send("add", { repository, category: category.toLowerCase() });
				// HACS clones and indexes the repo asynchronously; give it a moment
				// before checking whether the add actually took.
				await new Promise((resolve) => setTimeout(resolve, 2000));
				const added = await resolveRepository(store, repository);
				if (!added) {
					return errorResult(
						`${STORE_NAME[store.store]} did not accept '${repository}' as a ${category} repository. Common causes: ` +
							"the category doesn't match what's in hacs.json on the default branch, the repo " +
							"lacks a valid manifest for that category, or it's already in the default store " +
							"under a different id."
					);
				}
				return jsonResult({
					added: true,
					store: store.store,
					repository: added,
					next: `Call ha_hacs_download_repository with repository_id '${added.id}' to install it.`
				});
			})
	);

	server.registerTool(
		"ha_hacs_download_repository",
		{
			title: "Install (download) a community store repository",
			description:
				"Install or update a repository the community store (the Marketplace, or HACS before 2026.11) " +
				"already knows about — this is the step that actually writes its files into the config " +
				"directory. Accepts either the repository id (from ha_hacs_list_repositories or " +
				"ha_hacs_add_repository) or its 'owner/repo' full name. With HACS a newly installed " +
				"integration needs a Home Assistant restart before it can be set up; the Marketplace " +
				"loads a first install without one, but an update to code already running needs it. " +
				"restart_required in the answer says which. " +
				"The Marketplace refuses until the admin has accepted its warning in Settings → " +
				"Marketplace, and won't replace a built-in integration from here. Requires ha:config. Through Vome it also needs the key's \"Install third-party code\" tick (ha:code), off by default: this puts someone else's code into the home, where it runs with more than any key has. The owner turns it on at vome.io (Account → API tokens); locally HA_ALLOW_CODE.",
			inputSchema: {
				repository: z.string().describe("Repository id or 'owner/repo' full name."),
				version: z.string().optional().describe("Specific version/tag to install. Omit for the latest.")
			},
			annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
		},
		async ({ repository, version }) =>
			runTool(ctx.logger, "ha_hacs_download_repository", async () => {
				const decision = evaluateCodeInstall(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(refuseWrite(ctx));
				}
				const store = await openStore(ctx);
				const row = await resolveRepository(store, repository);
				if (!row) {
					return errorResult(
						`No ${STORE_NAME[store.store]} repository matches '${repository}'. Add it first with ha_hacs_add_repository, ` +
							"or check ha_hacs_list_repositories for the right id/full_name."
					);
				}
				const params: Record<string, unknown> = { repository: row.id };
				if (version) {
					params.version = version;
				}
				await store.send("install", params);
				const after = (await resolveRepository(store, row.id)) ?? row;
				return jsonResult({
					installed: true,
					store: store.store,
					repository: after,
					restart_required: restartPending(after),
					next: afterInstall(store.store, after)
				});
			})
	);

	server.registerTool(
		"ha_hacs_remove_repository",
		{
			title: "Remove a community store repository",
			description:
				"Uninstall a repository's files and stop the community store (the Marketplace, or HACS " +
				"before 2026.11) tracking it as custom. " +
				"Accepts either the repository id or its 'owner/repo' full name. Safe to call on a " +
				"repository that was never installed (it just stops tracking it). Requires ha:config.",
			inputSchema: {
				repository: z.string().describe("Repository id or 'owner/repo' full name.")
			},
			annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
		},
		async ({ repository }) =>
			runTool(ctx.logger, "ha_hacs_remove_repository", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(refuseWrite(ctx));
				}
				const store = await openStore(ctx);
				const row = await resolveRepository(store, repository);
				if (!row) {
					return errorResult(`No ${STORE_NAME[store.store]} repository matches '${repository}'.`);
				}
				if (row.installed) {
					await store.send("uninstall", { repository: row.id });
				}
				await store.send("untrack", { repository: row.id });
				return jsonResult({ removed: true, store: store.store, repository: row });
			})
	);
}
