import { codeWsDecision } from "../ha/wsPolicy.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";

/**
 * Supervisor / add-on store tools via the Home Assistant WebSocket
 * ``supervisor/api`` command. Works in direct mode and in VomeHome brokered
 * mode (portal proxies WS commands when the token has ha:config).
 */

const DEFAULT_VOME_REPO = "https://github.com/Vortitron/VomeSync";

interface SupervisorApiResult {
	result?: unknown;
	data?: unknown;
	message?: string;
	[key: string]: unknown;
}

export async function supervisorApi(
	ctx: ToolContext,
	endpoint: string,
	method: string,
	data?: Record<string, unknown>,
	timeoutSeconds?: number
): Promise<unknown> {
	const command: Record<string, unknown> = {
		type: "supervisor/api",
		endpoint,
		method: method.toLowerCase()
	};
	if (data !== undefined) {
		command.data = data;
	}
	const timeout = timeoutSeconds ?? defaultSupervisorTimeout(endpoint, method);
	if (timeout !== undefined) {
		command.timeout = timeout;
	}
	return ctx.ws.sendCommand(command);
}

// Home Assistant gives a supervisor/api call 10 seconds unless told
// otherwise, then answers `unknown_error` with an empty message — which the
// broker passes on as a bare 502. Stopping an add-on that shuts down
// cleanly, or starting one, routinely takes longer than that, so these
// calls ask for longer. The portal waits as long as the command asks, to
// a cap below its own worker timeout.
const SLOW_SUPERVISOR_CALL =
	/^\/(?:addons\/[^/]+\/(?:start|stop|restart|rebuild|update)|store\/addons\/[^/]+\/(?:install|update)|core\/(?:start|stop|restart|rebuild|update))\/?$/;
export const SLOW_SUPERVISOR_TIMEOUT_SECONDS = 50;
export const MAX_SUPERVISOR_TIMEOUT_SECONDS = 50;

export function defaultSupervisorTimeout(endpoint: string, method: string): number | undefined {
	if (method.toLowerCase() === "get") return undefined;
	return SLOW_SUPERVISOR_CALL.test(endpoint) ? SLOW_SUPERVISOR_TIMEOUT_SECONDS : undefined;
}

// Supervisor answers its log endpoints in plain text, and Home Assistant's
// supervisor/api command can only decode JSON — so `GET /addons/x/logs` there
// fails with a 502. The log route ha_get_supervisor_log uses reads them fine.
const LOG_SOURCES = new Set(["core", "supervisor", "host", "audio", "dns", "multicast", "observer", "cli"]);

export function supervisorLogTarget(
	endpoint: string
): { target: string; addonSlug?: string } | "unsupported" | null {
	const match = /^\/(?:addons\/([^/]+)|([a-z]+))\/logs(\/.*)?$/.exec(endpoint.replace(/\?.*$/, ""));
	if (!match) return null;
	const [, slug, source, rest] = match;
	if (source !== undefined && !LOG_SOURCES.has(source)) return null;
	if (rest !== undefined && rest !== "/") return "unsupported";
	return slug !== undefined ? { target: "addon", addonSlug: slug } : { target: source as string };
}

const ADDON_LIFECYCLE = /^\/addons\/([^/]+)\/(start|stop|restart)\/?$/;

export function unwrap(result: unknown): unknown {
	if (result && typeof result === "object") {
		const obj = result as SupervisorApiResult;
		if (obj.data !== undefined) return obj.data;
		if (obj.result !== undefined) return obj.result;
	}
	return result;
}

// Supervisor hands credentials back in plain text: GET /discovery carries the
// MQTT broker's password and other add-ons' API tokens, /services/mqtt the
// same login, and /addons/<slug>/info every add-on's options (database and
// broker logins among them). ha_supervisor_api replies land in an agent's
// context and transcript, so the values are replaced by a marker; the keys
// stay, and an empty value stays empty, so "is it set?" can still be answered.
// Programs that need a login get one through ha_provision_service_login,
// which never returns it either.
export const REDACTED = "[redacted]";
const SECRET_KEY =
	/(?:password|passwd|passphrase|^pass$|secret|token|psk|apikey|privatekey|secretkey|accesskey|encryptionkey|credentials?)$/;

function isSecretKey(key: string): boolean {
	return SECRET_KEY.test(key.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

export function redactSecrets(value: unknown): { value: unknown; redacted: string[] } {
	const found: string[] = [];
	const walk = (node: unknown, at: string, secret: boolean): unknown => {
		if (Array.isArray(node)) return node.map((item, i) => walk(item, `${at}[${i}]`, secret));
		if (node && typeof node === "object") {
			return Object.fromEntries(
				Object.entries(node).map(([key, child]) => [key, walk(child, at ? `${at}.${key}` : key, isSecretKey(key))])
			);
		}
		if (secret && (typeof node === "number" || (typeof node === "string" && node !== ""))) {
			found.push(at);
			return REDACTED;
		}
		return node;
	};
	return { value: walk(value, "", false), redacted: found };
}

// A redacted reply sent back as a write (read an add-on's options, change one,
// POST them) would set every password to the marker.
function carriesRedaction(value: unknown): boolean {
	if (value === REDACTED) return true;
	if (Array.isArray(value)) return value.some(carriesRedaction);
	if (value && typeof value === "object") return Object.values(value).some(carriesRedaction);
	return false;
}

// Supervisor answers a repo re-add with "already in the store", not
// "already exists" — the two guards used to only catch the latter, so a
// repo that was already present made the whole tool abort as if it had
// failed instead of moving on to the install step.
const REPO_ALREADY_PRESENT = /already exists|already in the store|already added/i;

// Supervisor installs by pulling/building a container image, which can run
// well past the broker's own request timeout. That surfaces here as a bare
// 502, but the install job keeps running server-side and often succeeds —
// the only way to tell is to poll /addons/<slug>/info afterwards.
const GATEWAY_TIMEOUT = /\b502\b|bad gateway|gateway.*time ?out|\btimed? ?out\b/i;

async function pollAddonInstalled(
	ctx: ToolContext,
	slug: string,
	{ attempts = 6, delayMs = 5000 }: { attempts?: number; delayMs?: number } = {}
): Promise<unknown | null> {
	for (let i = 0; i < attempts; i++) {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		try {
			return unwrap(await supervisorApi(ctx, `/addons/${slug}/info`, "get"));
		} catch {
			// Not installed yet (or still building) — keep waiting.
		}
	}
	return null;
}

type InstallOutcome =
	| { ok: true; result: unknown; note?: string }
	| { ok: false; error: string };

async function attemptInstall(ctx: ToolContext, slug: string): Promise<InstallOutcome> {
	try {
		const result = await supervisorApi(ctx, `/store/addons/${slug}/install`, "post");
		return { ok: true, result: unwrap(result) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!GATEWAY_TIMEOUT.test(message)) {
			return { ok: false, error: message };
		}
		const info = await pollAddonInstalled(ctx, slug);
		if (!info) {
			return { ok: false, error: message };
		}
		return {
			ok: true,
			result: info,
			note: `The install request returned "${message.slice(0, 120)}", but the add-on is installed — the build outlasted the request, it did not fail.`
		};
	}
}

function findVomeSlug(addons: unknown): string | null {
	if (!Array.isArray(addons)) return null;
	for (const item of addons) {
		if (!item || typeof item !== "object") continue;
		const row = item as { slug?: string; name?: string; repository?: string };
		const slug = String(row.slug || "");
		const name = String(row.name || "").toLowerCase();
		const repo = String(row.repository || "").toLowerCase();
		if (slug === "vome" || slug.endsWith("_vome") || name === "vome") {
			return slug;
		}
		if (repo.includes("vomesync") && (slug.includes("vome") || name.includes("vome"))) {
			return slug;
		}
	}
	return null;
}

export function registerAddonTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_supervisor_api",
		{
			title: "Call Home Assistant Supervisor API",
			description:
				"Call a Supervisor endpoint through Home Assistant's supervisor/api WebSocket command (e.g. /addons, /store/addons, /store/repositories). Requires a Supervised / HAOS install and ha:config for mutating methods. Use this for add-on store operations. Passwords, tokens and keys in replies (discovery, add-on options, service logins) are shown as \"[redacted]\", and a write that sends that marker back is refused.",
			inputSchema: {
				endpoint: z
					.string()
					.describe("Supervisor API path, e.g. /store/repositories or /addons/core_mosquitto/info"),
				method: z
					.enum(["get", "post", "put", "delete"])
					.default("get")
					.describe("HTTP method"),
				data: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Optional JSON body for POST/PUT"),
				timeout_seconds: z
					.number()
					.int()
					.positive()
					.max(MAX_SUPERVISOR_TIMEOUT_SECONDS)
					.optional()
					.describe(
						"How long Home Assistant waits for the Supervisor (its own default is 10 s). " +
							"Add-on and Core start/stop/restart/update/install already get 50 s, the most the public proxy in front of the portal will wait for."
					)
			},
			annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
		},
		async ({ endpoint, method: givenMethod, data, timeout_seconds }) =>
			runTool(ctx.logger, "ha_supervisor_api", async () => {
				const method = givenMethod ?? "get";
				const safety = ctx.instances.currentSafety();
				if (!safety.allowWrite && method !== "get") {
					return errorResult(
						ctx.instances.brokered
							? "Refused: Supervisor writes are blocked locally for this instance " +
								"(write:false in VOMEHOME_INSTANCES). Otherwise the API key decides."
							: "Writes disabled (set HA_ALLOW_WRITE=true in direct mode)."
					);
				}
				const code = codeWsDecision("supervisor/api", safety, {
					type: "supervisor/api",
					endpoint,
					method,
					data
				} as Record<string, unknown>);
				if (code && !code.allowed) {
					return errorResult(`Refused: installing an add-on or adding an add-on store puts third-party code into the home. ${code.reason}`);
				}
				if (method !== "get" && carriesRedaction(data)) {
					return errorResult(
						`Refused: the body contains "${REDACTED}", which would overwrite a real password or token with ` +
							"that text. ha_supervisor_api hides secrets in its replies, and Supervisor replaces an add-on's " +
							"options as a whole, so options that hold a secret cannot be rewritten from here. Ask the owner " +
							"to make the change in the add-on's Configuration tab, or use ha_provision_service_login to give " +
							"a program its own login."
					);
				}
				const logs = method === "get" ? supervisorLogTarget(endpoint) : null;
				if (logs === "unsupported") {
					return errorResult(
						"Supervisor serves its logs as plain text, which Home Assistant's supervisor/api command cannot pass on. " +
							"Use ha_get_supervisor_log (target, addon_slug, tail_lines) for the current log; " +
							"follow, boot and range variants are not available."
					);
				}
				if (logs) {
					const text = await ctx.rest.getSupervisorLog(logs.target, logs.addonSlug);
					return jsonResult({
						endpoint,
						method,
						note: "Read through the log route (the one ha_get_supervisor_log uses): supervisor/api cannot carry plain text.",
						result: text
					});
				}
				try {
					const result = await supervisorApi(ctx, endpoint, method, data, timeout_seconds);
					const { value, redacted } = redactSecrets(unwrap(result));
					return jsonResult({
						endpoint,
						method,
						result: value,
						...(redacted.length
							? {
									redacted,
									note: `Passwords, tokens and keys are shown as "${REDACTED}"; they are set, but not passed to agents.`
								}
							: {})
					});
				} catch (error) {
					const lifecycle = ADDON_LIFECYCLE.exec(endpoint);
					const message = error instanceof Error ? error.message : String(error);
					if (!lifecycle || !GATEWAY_TIMEOUT.test(message)) throw error;
					// The Supervisor carries on after the call gives up, so say
					// where the add-on actually stands rather than "502".
					let state: unknown = null;
					try {
						const info = unwrap(await supervisorApi(ctx, `/addons/${lifecycle[1]}/info`, "get")) as
							| { state?: unknown }
							| null;
						state = info?.state ?? null;
					} catch {
						// Leave state unknown.
					}
					return errorResult(
						`${lifecycle[2]} of ${lifecycle[1]} did not answer in time (${message.slice(0, 160)}). ` +
							`The Supervisor may still be working on it; the add-on's state is now ${JSON.stringify(state)}. ` +
							"Check again with GET /addons/" + lifecycle[1] + "/info, or call the hassio.addon_" + lifecycle[2] + " service."
					);
				}
			})
	);

	server.registerTool(
		"ha_addon_install_vome",
		{
			title: "Install the Vome add-on",
			description:
				"Developer helper: add the VomeSync GitHub add-on repository to the Supervisor store (if missing), install the Vome add-on, and start it. Requires HAOS/Supervised. In brokered mode the API key's ha:config scope is authoritative — no HA_ALLOW_WRITE env flag needed. After install, restart Home Assistant once so custom_components/vomesync is loaded, then add the Vome integration.",
			inputSchema: {
				repository_url: z
					.string()
					.default(DEFAULT_VOME_REPO)
					.describe("Add-on repository git URL (default: https://github.com/Vortitron/VomeSync)"),
				skip_start: z
					.boolean()
					.default(false)
					.describe("If true, install but do not start the add-on")
			},
			annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
		},
		async ({ repository_url, skip_start }) =>
			runTool(ctx.logger, "ha_addon_install_vome", async () => {
				const safety = ctx.instances.currentSafety();
				if (!safety.allowWrite || !safety.allowConfigWrite) {
					return errorResult(
						ctx.instances.brokered
							? "Refused: installing add-ons is blocked locally for this instance " +
								"(write/config false in VOMEHOME_INSTANCES). Otherwise the API key decides."
							: "Refused: installing add-ons needs HA_ALLOW_WRITE and HA_ALLOW_CONFIG_WRITE in direct mode."
					);
				}
				const steps: Array<Record<string, unknown>> = [];
				const repoUrl = repository_url || DEFAULT_VOME_REPO;

				try {
					const addRepo = await supervisorApi(ctx, "/store/repositories", "post", {
						repository: repoUrl
					});
					steps.push({ step: "add_repository", ok: true, result: unwrap(addRepo) });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (REPO_ALREADY_PRESENT.test(message)) {
						steps.push({ step: "add_repository", ok: true, note: "already added" });
					} else {
						steps.push({ step: "add_repository", ok: false, error: message });
						return errorResult(
							`Failed to add repository ${repoUrl}: ${message}. ` +
								`Is this a Supervised/HAOS instance? (Container-only HA has no add-on store.)`
						);
					}
				}

				// Give Supervisor a moment to clone/index the repo.
				await new Promise((resolve) => setTimeout(resolve, 2500));

				let slug: string | null = null;
				try {
					const store = unwrap(await supervisorApi(ctx, "/store/addons", "get"));
					const list =
						store && typeof store === "object" && Array.isArray((store as { addons?: unknown }).addons)
							? (store as { addons: unknown[] }).addons
							: store;
					slug = findVomeSlug(list);
					steps.push({
						step: "resolve_slug",
						ok: Boolean(slug),
						slug,
						scanned: Array.isArray(list) ? list.length : 0
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return errorResult(`Added the repository but could not list store add-ons: ${message}`);
				}

				if (!slug) {
					return errorResult(
						`Repository added but no Vome add-on was found in the store. ` +
							`Confirm ${repoUrl} has repository.yaml at the repo root and a vome/config.yaml folder on the default branch.`
					);
				}

				const first = await attemptInstall(ctx, slug);
				if (first.ok) {
					steps.push({ step: "install", ok: true, slug, result: first.result, note: first.note });
				} else if (/already installed/i.test(first.error)) {
					steps.push({ step: "install", ok: true, slug, note: "already installed" });
				} else if (/no host internet|internet_host/i.test(first.error)) {
					// Supervisor job gate: host_internet false even when git clone worked.
					try {
						await supervisorApi(ctx, "/jobs/options", "post", {
							ignore_conditions: ["internet_host"]
						});
						steps.push({
							step: "ignore_internet_host",
							ok: true,
							note: "Supervisor reported no host internet; temporarily ignoring internet_host"
						});
					} catch (optionsError) {
						const optionsMessage =
							optionsError instanceof Error ? optionsError.message : String(optionsError);
						steps.push({ step: "ignore_internet_host", ok: false, error: optionsMessage });
						return jsonResult({ ok: false, slug, steps, error: optionsMessage });
					}

					const retry = await attemptInstall(ctx, slug);

					// Put the protection back either way. Leaving a job condition
					// ignored is what makes Home Assistant show "Unsupported system
					// — Protections disabled" from then on, long after the install
					// it was needed for has finished.
					try {
						await supervisorApi(ctx, "/jobs/options", "post", { ignore_conditions: [] });
						steps.push({ step: "restore_internet_host", ok: true });
					} catch (restoreError) {
						const restoreMessage =
							restoreError instanceof Error ? restoreError.message : String(restoreError);
						steps.push({
							step: "restore_internet_host",
							ok: false,
							error: restoreMessage,
							note:
								"Protections are still disabled — Home Assistant will report this system " +
								"as unsupported. Clear it with: ha jobs options --ignore-conditions ''"
						});
					}

					if (retry.ok) {
						steps.push({ step: "install", ok: true, slug, result: retry.result, note: retry.note });
					} else {
						steps.push({ step: "install", ok: false, slug, error: retry.error });
						return jsonResult({
							ok: false,
							slug,
							steps,
							error: retry.error,
							hint:
								"Supervisor blocked install (no host internet). On the HA host run: " +
								"ha jobs options --ignore-conditions internet_host  then retry install, " +
								"or fix DNS/connectivity so Supervisor's host_internet check passes."
						});
					}
				} else {
					steps.push({ step: "install", ok: false, slug, error: first.error });
					return jsonResult({
						ok: false,
						slug,
						steps,
						error: first.error,
						hint: GATEWAY_TIMEOUT.test(first.error)
							? `The install request timed out and ${slug} was still not installed after polling. ` +
								`Supervisor may yet be building it — check ha_supervisor_api GET /addons/${slug}/info.`
							: undefined
					});
				}

				if (!skip_start) {
					try {
						const started = await supervisorApi(ctx, `/addons/${slug}/start`, "post");
						steps.push({ step: "start", ok: true, slug, result: unwrap(started) });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (/already running|not stopped/i.test(message)) {
							steps.push({ step: "start", ok: true, slug, note: "already running" });
						} else {
							steps.push({ step: "start", ok: false, slug, error: message });
						}
					}
				}

				// Declaring ingress and a panel_title is not enough to appear in
				// the sidebar: "Show in sidebar" is a per-install Supervisor
				// setting that defaults off. Without this the add-on installs,
				// starts, and stays invisible -- and nothing else in the UI
				// links to it, so you only find it if you knew it was there.
				// Provisioning already does this (scripts/lib/ha_post_install.sh);
				// installing over MCP skipped it and got a hidden panel.
				try {
					await supervisorApi(ctx, `/addons/${slug}/options`, "post", {
						ingress_panel: true
					});
					steps.push({ step: "show_in_sidebar", ok: true, slug });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					steps.push({
						step: "show_in_sidebar",
						ok: false,
						slug,
						error: message,
						note: "The add-on is installed but will not show in the sidebar until " +
							`"Show in sidebar" is turned on for ${slug}.`
					});
				}

				return jsonResult({
					ok: true,
					slug,
					repository: repoUrl,
					next_steps: [
						"Restart Home Assistant Core once so custom_components/vomesync is loaded.",
						"Settings → Devices & services → Add Integration → Vome.",
						"Open the Vome sidebar panel (add-on ingress) for remote access / LAN tunnels."
					],
					steps
				});
			})
	);
}
