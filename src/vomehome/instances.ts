import { AsyncLocalStorage } from "node:async_hooks";
import type { Config, InstanceAccess, SafetyConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { HaApiError } from "../ha/restClient.js";
import type { HaRequestOptions, HaRestClient } from "../ha/restClient.js";
import { createBrokeredHaRestClient } from "../ha/brokeredClient.js";
import { withFailoverAwareness, type FailoverChecker } from "./failover.js";

/**
 * Multi-instance access manager.
 *
 * The MCP can talk to more than one VomeHome instance. This manager owns:
 *   - a per-instance access registry (each instance's own write/config flags —
 *     distinct from the account-wide VOMEHOME_ALLOW_CREATE);
 *   - the currently-active instance (HA tools route here);
 *   - a cache of brokered REST clients, one per instance;
 *   - a stable {@link HaRestClient} proxy (`rest`) that always forwards to the
 *     active instance so tools never hold a stale, single-instance client.
 *
 * It is created once in index.ts and threaded through the ToolContext — there is
 * no module-level mutable singleton. The only mutable state (active instance +
 * runtime-created instances) lives on this per-process object.
 *
 * One call can be routed to another instance without moving the session
 * (`runOn`, used for a tool's `instance_id`): inside it, everything that asks
 * for "the active instance" — `activeId`, `rest`, `currentSafety`, the
 * brokered WebSocket and ESPHome clients — gets the routed one, through an
 * AsyncLocalStorage scoped to that call, so concurrent calls of the same
 * session each keep their own target. `sessionActiveId` always answers the
 * session's own, which is what the hosted server remembers.
 */

/** The one implicit instance of a direct connection. */
export const DIRECT_INSTANCE_ID = "(direct)";
const DIRECT_ID = DIRECT_INSTANCE_ID;

export interface ResolvedTarget {
	id: string;
	access: InstanceAccess;
	/** True when the instance was declared (env or created), not a transient read-only target. */
	inRegistry: boolean;
}

export interface InstanceManager {
	/** True in brokered mode (multi-instance applies); false for a single direct HA. */
	readonly brokered: boolean;
	/** Stable client that always targets the active instance. Tools use this. */
	readonly rest: HaRestClient;
	/**
	 * The instance HA tools target right now: the one this call was routed to
	 * with `runOn`, else the session's active instance.
	 */
	activeId(): string;
	/** The session's own active instance, ignoring any per-call routing. */
	sessionActiveId(): string;
	/**
	 * Runs `fn` with this one call routed to `instanceId` (a declared or
	 * adopted instance — check with `has` first): HA tools, permission checks
	 * and the stamp all see it as active, while the session's active instance
	 * and its remembered choice stay as they were. Direct mode has only its
	 * one Home Assistant and throws for any other id.
	 */
	runOn<T>(instanceId: string, fn: () => T): T;
	/** The full access registry (copied), for tool output / diagnostics. */
	list(): InstanceAccess[];
	/** True when an instance id is declared in the registry. */
	has(id: string): boolean;
	/** Resolved access for an instance (active when omitted). */
	access(instanceId?: string): InstanceAccess;
	/** Safety policy for an instance: per-instance write/config + global deny/allow domains. */
	safetyFor(instanceId?: string): SafetyConfig;
	/** Safety policy for the active instance. */
	currentSafety(): SafetyConfig;
	/** Brokered REST client for the active instance (or the single direct client). */
	currentRest(): HaRestClient;
	/** Switch the active instance. Undeclared ids become transient read-only targets. */
	use(instanceId: string): ResolvedTarget;
	/**
	 * Register an instance created via the MCP with full (write + config) access
	 * and make it active. Implements "if you can create it, you own it" on the
	 * client. The portal separately grants the creating API key full HA scopes
	 * on that instance; these flags only stop the local write-guard refusing
	 * before the request is sent.
	 */
	registerCreated(id: string, label?: string): InstanceAccess;
	/**
	 * Drop an instance that no longer exists (deleted through the MCP). If the
	 * session was on it, the session is left on no instance: it must never
	 * slide on to another home by itself. Returns whether it was the active one.
	 */
	forget(id: string): boolean;
	/**
	 * The instance this session explicitly moved to (with `use` or by creating
	 * one), or null while it is still on the one it started on. The hosted
	 * server remembers only this, so a fallback the session made on its own
	 * is never saved as somebody's choice.
	 */
	chosenId(): string | null;
	/**
	 * Move the session to `id` without counting it as the caller's choice:
	 * used when the starting default is offline and nobody picked it.
	 */
	fallBackTo(id: string): ResolvedTarget;
}

/**
 * What a hosted session with no home says instead of trying a Home Assistant
 * call. Written for the agent reading it: the next step first.
 */
export const NO_HOME_YET =
	"This key reaches no home yet, so there is no Home Assistant for this tool to work on. " +
	"To get one, call vomehome_create_instance: it starts a new, empty Home Assistant, makes it this session's " +
	"home and gives this key full access to it; then call ha_wait_until_running, as a new home takes a few minutes " +
	"to boot. If the account already has homes, this key was not given access to any of them: the owner changes " +
	"that under Account -> API tokens in the Vome portal.";

/**
 * What a session says when it is on no home but can reach some: after it
 * deleted the one it was on. It names them, since the next step is to pick.
 */
export function noHomeSelected(ids: string[]): string {
	return (
		"No home is selected in this session: the one it was on has been deleted. " +
		`Choose one with vomehome_use_instance (${ids.join(", ")}), name one with instance_id, ` +
		"or start a new one with vomehome_create_instance."
	);
}

export function createInstanceManager(
	config: Config,
	logger: Logger,
	directRest?: HaRestClient,
	options: {
		/**
		 * Asks whether a CHAP failover is active for an instance. Given, each
		 * brokered client turns a restart-shaped failure into "the standby is
		 * running this home" when that is so (vomehome/failover.ts).
		 */
		failover?: FailoverChecker;
	} = {}
): InstanceManager {
	const brokered = config.brokered;
	const registry = new Map<string, InstanceAccess>();
	for (const entry of config.vomehome.instances) {
		registry.set(entry.id, { ...entry });
	}
	// Direct mode: a single implicit instance whose access is the global safety.
	if (!brokered) {
		registry.set(DIRECT_ID, {
			id: DIRECT_ID,
			write: config.safety.allowWrite,
			config: config.safety.allowConfigWrite,
			label: "direct"
		});
	}

	let active = brokered
		? config.vomehome.instanceId || config.vomehome.instances[0]?.id || ""
		: DIRECT_ID;

	let chosen: string | null = null;

	// The instance one call was routed to (runOn), scoped to that call's async context.
	const routed = new AsyncLocalStorage<string>();
	const current = (): string => routed.getStore() ?? active;

	const clientCache = new Map<string, HaRestClient>();

	/**
	 * Access for an instance the operator never declared.
	 *
	 * This used to be a hard read-only. That predates permissions moving onto
	 * the API key: in brokered mode the portal already enforces this token's
	 * per-instance ha:write / ha:config, so a blanket client-side no meant an
	 * agent holding a fully-scoped key still could not write to an instance it
	 * had switched to — and, worse, `use()` cached the refusal for the rest of
	 * the session. It also disagreed with the registry itself, where an entry
	 * that omits its flags inherits the permissive brokered default.
	 *
	 * So an undeclared instance inherits the same global default. That is
	 * permissive in brokered mode (defer to the key's scopes) but still honours
	 * an explicit HA_ALLOW_WRITE=false as a local-only restriction.
	 */
	function undeclaredEntry(id: string): InstanceAccess {
		return { id, write: config.safety.allowWrite, config: config.safety.allowConfigWrite };
	}

	function access(instanceId?: string): InstanceAccess {
		const id = instanceId ?? current();
		if (!brokered) {
			return registry.get(DIRECT_ID) as InstanceAccess;
		}
		return registry.get(id) ?? undeclaredEntry(id);
	}

	function safetyFor(instanceId?: string): SafetyConfig {
		const a = access(instanceId);
		return {
			allowWrite: a.write,
			allowConfigWrite: a.config,
			denyDomains: config.safety.denyDomains,
			allowDomains: config.safety.allowDomains,
			// Account-wide like the key's tick, not per instance.
			allowRadio: config.safety.allowRadio === true,
			allowCode: config.safety.allowCode === true,
			allowAiTools: config.safety.allowAiTools === true
		};
	}

	function restFor(id: string): HaRestClient {
		if (!brokered) {
			if (!directRest) {
				throw new HaApiError("No Home Assistant REST client is configured.", 0, "");
			}
			return directRest;
		}
		if (!id) {
			throw new HaApiError(
				config.hosted
					? NO_HOME_YET
					: "No active VomeHome instance is selected. Set VOMEHOME_INSTANCE_ID, declare VOMEHOME_INSTANCES, " +
						"or call vomehome_use_instance / vomehome_create_instance first.",
				0,
				""
			);
		}
		let client = clientCache.get(id);
		if (!client) {
			const brokeredClient = createBrokeredHaRestClient(config, logger, id);
			client = options.failover
				? withFailoverAwareness(brokeredClient, id, options.failover, (standby) => registry.has(standby))
				: brokeredClient;
			clientCache.set(id, client);
		}
		return client;
	}

	function currentRest(): HaRestClient {
		return restFor(current());
	}

	function runOn<T>(instanceId: string, fn: () => T): T {
		const id = (instanceId ?? "").trim();
		if (!brokered) {
			if (id !== DIRECT_ID) {
				throw new HaApiError(
					"A single direct Home Assistant is configured (HA_URL/HA_TOKEN), so a call cannot be routed to " +
						`another instance ("${id}").`,
					0,
					""
				);
			}
			return fn();
		}
		if (!id) {
			throw new HaApiError("instance_id is required.", 0, "");
		}
		return routed.run(id, fn);
	}

	function use(instanceId: string): ResolvedTarget {
		const target = switchTo(instanceId);
		if (brokered) {
			chosen = target.id;
		}
		return target;
	}

	function switchTo(instanceId: string): ResolvedTarget {
		const id = (instanceId ?? "").trim();
		if (!id) {
			throw new HaApiError("instance_id is required.", 0, "");
		}
		if (!brokered) {
			return { id: DIRECT_ID, access: registry.get(DIRECT_ID) as InstanceAccess, inRegistry: true };
		}
		const inRegistry = registry.has(id);
		if (!inRegistry) {
			// Adopt the undeclared (but token-reachable) instance at the global
			// default so the switch is not a one-way downgrade for the session.
			registry.set(id, undeclaredEntry(id));
		}
		active = id;
		logger.debug(`Active VomeHome instance -> ${id}`);
		return { id, access: registry.get(id) as InstanceAccess, inRegistry };
	}

	function registerCreated(id: string, label?: string): InstanceAccess {
		const entry: InstanceAccess = { id, write: true, config: true, created: true };
		if (label) {
			entry.label = label;
		}
		registry.set(id, entry);
		if (brokered) {
			active = id;
			chosen = id;
			clientCache.delete(id);
		}
		logger.debug(`Registered created instance ${id} with full access (now active)`);
		return entry;
	}

	function forget(id: string): boolean {
		registry.delete(id);
		clientCache.delete(id);
		if (chosen === id) {
			chosen = null;
		}
		if (brokered && active === id) {
			active = "";
			logger.debug(`Instance ${id} is gone; the session is on no instance`);
			return true;
		}
		return false;
	}

	// A stable proxy implementing HaRestClient by delegating every call to the
	// active instance's client. Tools keep `ctx.rest` and never see the switch.
	const rest: HaRestClient = {
		request<T = unknown>(path: string, options?: HaRequestOptions): Promise<T> {
			return currentRest().request<T>(path, options);
		},
		ping: () => currentRest().ping(),
		getConfig: () => currentRest().getConfig(),
		getStates: () => currentRest().getStates(),
		getState: (entityId) => currentRest().getState(entityId),
		getServices: () => currentRest().getServices(),
		callService: (domain, service, data, target, options) =>
			currentRest().callService(domain, service, data, target, options),
		renderTemplate: (template, variables) => currentRest().renderTemplate(template, variables),
		checkConfig: () => currentRest().checkConfig(),
		getErrorLog: () => currentRest().getErrorLog(),
		getSupervisorLog: (target, addonSlug) => currentRest().getSupervisorLog(target, addonSlug),
		getCameraImage: (entityId, width) => currentRest().getCameraImage(entityId, width),
		startStateWatch: (entityIds, jobId) => currentRest().startStateWatch(entityIds, jobId),
		getLogbook: (params) => currentRest().getLogbook(params),
		getHistory: (params) => currentRest().getHistory(params),
		fireEvent: (eventType, data) => currentRest().fireEvent(eventType, data),
		getAutomationConfig: (automationId) => currentRest().getAutomationConfig(automationId),
		upsertAutomationConfig: (automationId, automationConfig) =>
			currentRest().upsertAutomationConfig(automationId, automationConfig),
		deleteAutomationConfig: (automationId) => currentRest().deleteAutomationConfig(automationId),
		getScriptConfig: (scriptId) => currentRest().getScriptConfig(scriptId),
		upsertScriptConfig: (scriptId, scriptConfig) => currentRest().upsertScriptConfig(scriptId, scriptConfig),
		deleteScriptConfig: (scriptId) => currentRest().deleteScriptConfig(scriptId),
		getSceneConfig: (sceneId) => currentRest().getSceneConfig(sceneId),
		upsertSceneConfig: (sceneId, sceneConfig) => currentRest().upsertSceneConfig(sceneId, sceneConfig),
		deleteSceneConfig: (sceneId) => currentRest().deleteSceneConfig(sceneId),
		sendWsCommand: (command) => currentRest().sendWsCommand(command),
		speechToText: (entityId, wavBase64, language) => currentRest().speechToText(entityId, wavBase64, language),
		dashboardScreenshot: (screenshot) => currentRest().dashboardScreenshot(screenshot),
		// Optional on the client (a direct one has no such thing), so it is
		// looked up on the active client: tools ask whether it is there.
		get runOperation() {
			const client = currentRest();
			return client.runOperation
				? <T = unknown>(key: string, params?: Record<string, unknown>) => client.runOperation!<T>(key, params)
				: undefined;
		}
	};

	return {
		brokered,
		rest,
		activeId: current,
		sessionActiveId: () => active,
		runOn,
		list: () => [...registry.values()].map((entry) => ({ ...entry })),
		has: (id) => registry.has(id),
		access,
		safetyFor,
		currentSafety: () => safetyFor(current()),
		currentRest,
		use,
		registerCreated,
		forget,
		chosenId: () => chosen,
		fallBackTo: switchTo
	};
}
