import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { userAgent } from "../version.js";
import { rateLimitedMessage } from "../rateLimit.js";

/**
 * Client for the VomeHome portal API (managed Home Assistant hosting).
 *
 * It speaks the portal's token-authenticated JSON API under `/api/v1/instances`,
 * authenticating with a personal access token (PAT) that the user mints in the
 * portal after logging in with GitHub. The PAT is sent as a bearer token.
 *
 * The endpoints intentionally mirror what the portal already does from its web
 * UI (list servers, reboot, create, one-click HA login) so that an agent can
 * perform the same "basic" operations from the editor while advanced management
 * stays behind a full browser login on the portal.
 */

const INSTANCES_PATH = "/api/v1/instances";

export interface VomeHomeLiveStatus {
	reachable?: boolean;
	haState?: string;
	haHealth?: string;
}

export interface VomeHomeInstance {
	id: string;
	name?: string;
	status?: string;
	/** How the portal reaches it: "vome" (hosted VM), "relay" (the home dials in) or "external". */
	kind?: string;
	tier?: string;
	haUrl?: string;
	customDomain?: string;
	createdAt?: string;
	live?: VomeHomeLiveStatus;
}

export interface VomeHomeActionResult {
	success: boolean;
	message?: string;
}

export interface VomeHomeLoginUrl {
	url: string;
	expiresAt?: string;
}

export interface CreateInstanceInput {
	name: string;
	timezone?: string;
}

export interface CreatedVomeHomeInstance extends VomeHomeInstance {
	/** Per-instance HA scopes the portal granted this API key on create. */
	grantedScopes?: string[];
}

export interface CreateGuestLinkInput {
	/** Non-admin unless true. Admin grants full control — choose deliberately. */
	admin?: boolean;
	/** Lovelace url_path to land on after sign-in, instead of the default dashboard. */
	dashboard?: string;
	/** Seconds until the guest link is auto-revoked. Portal default 24h, capped at 30 days. */
	expiresIn?: number;
}

export interface GuestLink {
	id: string;
	url: string;
	expiresAt?: number;
}

export interface GuestLinkSummary {
	id: string;
	admin: boolean;
	dashboard?: string;
	createdAt?: number;
	expiresAt?: number;
	revokedAt?: number;
}

export interface VomeHomeClient {
	isEnabled(): boolean;
	/**
	 * The account's instances. ``live: true`` asks the portal to probe each one
	 * (``?live=1``): slower, but the only way to tell an offline home, such as a
	 * relay whose component is no longer connected, from a working one.
	 */
	listInstances(options?: { live?: boolean }): Promise<VomeHomeInstance[]>;
	getInstance(id: string): Promise<VomeHomeInstance>;
	restartInstance(id: string): Promise<VomeHomeActionResult>;
	/**
	 * Deletes an instance this key created. The portal decides whether it
	 * may (the creating key only, within a few days, name confirmed).
	 */
	deleteInstance(id: string, confirmName: string): Promise<void>;
	createInstance(input: CreateInstanceInput): Promise<CreatedVomeHomeInstance>;
	getLoginUrl(id: string): Promise<VomeHomeLoginUrl>;
	createGuestLink(id: string, input: CreateGuestLinkInput): Promise<GuestLink>;
	listGuestLinks(id: string): Promise<GuestLinkSummary[]>;
	revokeGuestLink(id: string, linkId: string): Promise<void>;
	getOnboarding(id: string): Promise<OnboardingState>;
	completeOnboarding(id: string, coreConfig?: Record<string, unknown>): Promise<OnboardingResult>;
	/**
	 * CHAP: the portal's CHAP page actions (``/api/v1/instances/<id>/chap[/<path>]``).
	 * A refused action (409) comes back as its JSON (``{ok: false, error}``),
	 * not as an exception: the reason is what the agent needs to tell the user.
	 */
	chap(id: string, path?: string, method?: string, body?: unknown): Promise<Record<string, unknown>>;
	/**
	 * Backups in the home's Vome backup location
	 * (``/api/v1/instances/<id>/backups[/<path>]``).
	 */
	backups(id: string, path?: string, method?: string): Promise<Record<string, unknown>>;
	/**
	 * A short-lived link that writes one config file when the file is POSTed
	 * to it, with no key (``/ha/files/upload-link``): how the hosted MCP's
	 * agent gets a file off its own machine.
	 */
	fileUploadLink(id: string, path: string): Promise<{ url: string; expires_at?: number; max_bytes?: number }>;
	/**
	 * A single-use pass that stands in for VomeSync's CAPTCHA when this home
	 * makes a switch public (``POST /api/v1/instances/<id>/vomesync-pass``).
	 * Only an account paying for Vome gets one; a refusal (403) comes back as
	 * ``{paying: false, error}`` rather than an exception.
	 */
	vomesyncPass(id: string): Promise<VomeSyncPass>;
	/**
	 * The owner's rules for the AI using this key (``GET /api/v1/rules``): the
	 * account's and this key's own. Any live key may read them.
	 */
	rules(): Promise<{ account: string; key: string; keyName: string }>;
	/**
	 * Configuration changes keys made to this home, newest first
	 * (``GET /api/v1/instances/<id>/ha/changes``).
	 */
	listChanges(id: string, filters?: ChangeFilters): Promise<Record<string, unknown>>;
	/**
	 * Undo one recorded change (``POST …/ha/changes/<change_id>/undo``). A
	 * refusal (403 missing tick, 404, 409 changed since or no copy, 502 home
	 * offline) comes back as its JSON with ``ok: false``, not as an exception:
	 * the reason, and the versions to compare, are what the agent needs.
	 */
	undoChange(id: string, changeId: string, force?: boolean): Promise<Record<string, unknown>>;
}

export interface ChangeFilters {
	/** A key id, or "mine" for the key making the call. */
	key?: string;
	kind?: string;
	target?: string;
	limit?: number;
}

export interface VomeSyncPass {
	pass?: string;
	expires_at?: number;
	paying: boolean;
	error?: string;
}

/** Which Home Assistant setup-wizard steps are still outstanding. */
export interface OnboardingState {
	onboarded: boolean;
	steps: { step: string; done: boolean }[];
}

/** What finishing the wizard actually did. */
export interface OnboardingResult {
	completed: string[];
	alreadyDone: string[];
	coreConfigApplied: boolean;
	steps: { step: string; done: boolean }[];
}

/** Thrown for any non-2xx VomeHome portal response (or a timeout). */
export class VomeHomeError extends Error {
	readonly status: number;
	readonly body: string;

	constructor(message: string, status = 0, body = "") {
		super(message);
		this.name = "VomeHomeError";
		this.status = status;
		this.body = body;
	}
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const out = value.filter((item): item is string => typeof item === "string" && item.length > 0);
	return out.length > 0 ? out : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalises one instance object from the portal into our camelCase shape,
 * tolerating either snake_case (the portal's convention) or camelCase keys so
 * the client is resilient to minor API differences.
 */
export function normaliseInstance(raw: unknown): VomeHomeInstance {
	if (!isRecord(raw)) {
		throw new VomeHomeError("VomeHome API returned a non-object instance.");
	}
	const id = asString(raw.id);
	if (!id) {
		throw new VomeHomeError("VomeHome API returned an instance without an id.");
	}
	const liveRaw = isRecord(raw.live) ? raw.live : undefined;
	const live: VomeHomeLiveStatus | undefined = liveRaw
		? {
				reachable: asBoolean(liveRaw.reachable),
				haState: asString(liveRaw.ha_state) ?? asString(liveRaw.haState),
				haHealth: asString(liveRaw.ha_health) ?? asString(liveRaw.haHealth)
			}
		: undefined;
	return {
		id,
		name: asString(raw.name),
		status: asString(raw.status),
		kind: asString(raw.kind),
		tier: asString(raw.tier),
		haUrl: asString(raw.ha_url) ?? asString(raw.haUrl),
		customDomain: asString(raw.custom_domain) ?? asString(raw.customDomain),
		createdAt: asString(raw.created_at) ?? asString(raw.createdAt),
		live
	};
}

export function createVomeHomeClient(config: Config, logger: Logger): VomeHomeClient {
	const { apiUrl, token } = config.vomehome;

	function assertEnabled(): void {
		if (!config.vomehome.enabled) {
			throw new VomeHomeError(
				"VomeHome is not configured. Set VOMEHOME_TOKEN (mint one in the VomeHome portal under Account -> API tokens) to enable VomeHome tools."
			);
		}
	}

	async function request<T>(
		path: string,
		options: { method?: string; body?: unknown } = {}
	): Promise<T> {
		assertEnabled();
		const method = options.method ?? "GET";
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), config.timeoutMs);
		logger.debug(`VomeHome ${method} ${path}`);
		try {
			const response = await fetch(`${apiUrl}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					"User-Agent": userAgent(),
					Accept: "application/json",
					...(options.body !== undefined ? { "Content-Type": "application/json" } : {})
				},
				body: options.body === undefined ? undefined : JSON.stringify(options.body),
				signal: controller.signal
			});
			const text = await response.text();
			if (!response.ok) {
				throw new VomeHomeError(
					rateLimitedMessage(response.status, text, response.headers.get("retry-after")) ??
						`VomeHome ${method} ${path} responded ${response.status} ${response.statusText}`,
					response.status,
					text
				);
			}
			return (text.length > 0 ? JSON.parse(text) : undefined) as T;
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") {
				throw new VomeHomeError(
					`VomeHome ${method} ${path} timed out after ${config.timeoutMs}ms`
				);
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async function listInstances(options: { live?: boolean } = {}): Promise<VomeHomeInstance[]> {
		const payload = await request<{ instances?: unknown }>(
			options.live ? `${INSTANCES_PATH}?live=1` : INSTANCES_PATH
		);
		const list = Array.isArray(payload?.instances) ? payload.instances : [];
		return list.map(normaliseInstance);
	}

	async function getInstance(id: string): Promise<VomeHomeInstance> {
		const payload = await request<{ instance?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}`
		);
		return normaliseInstance(payload?.instance);
	}

	async function restartInstance(id: string): Promise<VomeHomeActionResult> {
		const payload = await request<{ success?: unknown; message?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/restart`,
			{ method: "POST", body: {} }
		);
		return {
			success: asBoolean(payload?.success) ?? true,
			message: asString(payload?.message)
		};
	}

	async function deleteInstance(id: string, confirmName: string): Promise<void> {
		await request(`${INSTANCES_PATH}/${encodeURIComponent(id)}`, {
			method: "DELETE",
			body: { confirm_name: confirmName }
		});
	}

	async function createInstance(input: CreateInstanceInput): Promise<CreatedVomeHomeInstance> {
		const body: Record<string, unknown> = { name: input.name };
		if (input.timezone) {
			body.timezone = input.timezone;
		}
		const payload = await request<{ instance?: unknown }>(INSTANCES_PATH, {
			method: "POST",
			body
		});
		const instance = normaliseInstance(payload?.instance);
		const grantedScopes = isRecord(payload?.instance)
			? asStringList(payload.instance.granted_scopes)
			: undefined;
		return grantedScopes ? { ...instance, grantedScopes } : instance;
	}

	async function getLoginUrl(id: string): Promise<VomeHomeLoginUrl> {
		const payload = await request<{ url?: unknown; expires_at?: unknown; expiresAt?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/login-url`
		);
		const url = asString(payload?.url);
		if (!url) {
			throw new VomeHomeError("VomeHome login-url response did not contain a url.");
		}
		return {
			url,
			expiresAt: asString(payload?.expires_at) ?? asString(payload?.expiresAt)
		};
	}

	async function createGuestLink(id: string, input: CreateGuestLinkInput): Promise<GuestLink> {
		const body: Record<string, unknown> = {};
		if (input.admin !== undefined) body.admin = input.admin;
		if (input.dashboard !== undefined) body.dashboard = input.dashboard;
		if (input.expiresIn !== undefined) body.expires_in = input.expiresIn;
		const payload = await request<{ id?: unknown; url?: unknown; expires_at?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/guest-links`,
			{ method: "POST", body }
		);
		const url = asString(payload?.url);
		const linkId = asString(payload?.id);
		if (!url || !linkId) {
			throw new VomeHomeError("VomeHome guest-link create response did not contain an id/url.");
		}
		return { id: linkId, url, expiresAt: asNumber(payload?.expires_at) };
	}

	async function getOnboarding(id: string): Promise<OnboardingState> {
		const payload = await request<{ onboarded?: unknown; steps?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/onboarding`
		);
		const steps = Array.isArray(payload?.steps) ? payload.steps : [];
		return {
			onboarded: payload?.onboarded === true,
			steps: steps.filter(isRecord).map((row) => ({
				step: String(row.step ?? ""),
				done: row.done === true
			}))
		};
	}

	async function completeOnboarding(
		id: string,
		coreConfig?: Record<string, unknown>
	): Promise<OnboardingResult> {
		const body: Record<string, unknown> = {};
		if (coreConfig !== undefined) body.core_config = coreConfig;
		const payload = await request<{
			completed?: unknown;
			already_done?: unknown;
			core_config_applied?: unknown;
			steps?: unknown;
		}>(`${INSTANCES_PATH}/${encodeURIComponent(id)}/onboarding/complete`, {
			method: "POST",
			body
		});
		const steps = Array.isArray(payload?.steps) ? payload.steps : [];
		return {
			completed: Array.isArray(payload?.completed) ? payload.completed.map(String) : [],
			alreadyDone: Array.isArray(payload?.already_done)
				? payload.already_done.map(String)
				: [],
			coreConfigApplied: payload?.core_config_applied === true,
			steps: steps.filter(isRecord).map((row) => ({
				step: String(row.step ?? ""),
				done: row.done === true
			}))
		};
	}

	async function listGuestLinks(id: string): Promise<GuestLinkSummary[]> {
		const payload = await request<{ guest_links?: unknown }>(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/guest-links`
		);
		const list = Array.isArray(payload?.guest_links) ? payload.guest_links : [];
		return list.filter(isRecord).map((row) => ({
			id: asString(row.id) ?? "",
			admin: asBoolean(row.admin) ?? false,
			dashboard: asString(row.dashboard),
			createdAt: asNumber(row.created_at),
			expiresAt: asNumber(row.expires_at),
			revokedAt: asNumber(row.revoked_at)
		}));
	}

	async function revokeGuestLink(id: string, linkId: string): Promise<void> {
		await request(
			`${INSTANCES_PATH}/${encodeURIComponent(id)}/guest-links/${encodeURIComponent(linkId)}`,
			{ method: "DELETE" }
		);
	}

	async function chap(
		id: string,
		path = "",
		method = "GET",
		body?: unknown
	): Promise<Record<string, unknown>> {
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/chap${path ? `/${path}` : ""}`;
		try {
			const payload = await request<unknown>(url, {
				method,
				body: method === "GET" ? undefined : (body ?? {})
			});
			return isRecord(payload) ? payload : {};
		} catch (error) {
			if (error instanceof VomeHomeError && (error.status === 409 || error.status === 400)) {
				try {
					const parsed: unknown = JSON.parse(error.body);
					if (isRecord(parsed)) return { ok: false, ...parsed };
				} catch {
					// not JSON: fall through to the thrown error
				}
			}
			throw error;
		}
	}

	async function fileUploadLink(id: string, path: string) {
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/ha/files/upload-link?path=${encodeURIComponent(path)}`;
		const payload = await request<unknown>(url, { method: "POST", body: {} });
		if (!isRecord(payload) || typeof payload.url !== "string") {
			throw new VomeHomeError("VomeHome gave no upload link", 502, JSON.stringify(payload ?? null));
		}
		return payload as { url: string; expires_at?: number; max_bytes?: number };
	}

	async function backups(id: string, path = "", method = "GET"): Promise<Record<string, unknown>> {
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/backups${path ? `/${path}` : ""}`;
		const payload = await request<unknown>(url, { method, body: method === "GET" ? undefined : {} });
		return isRecord(payload) ? payload : {};
	}

	async function rules(): Promise<{ account: string; key: string; keyName: string }> {
		const payload = await request<unknown>("/api/v1/rules");
		const text = (name: string): string => {
			const value = isRecord(payload) ? payload[name] : undefined;
			return typeof value === "string" ? value.trim() : "";
		};
		return { account: text("account"), key: text("key"), keyName: text("key_name") };
	}

	async function listChanges(id: string, filters: ChangeFilters = {}): Promise<Record<string, unknown>> {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(filters)) {
			if (value !== undefined && value !== "") params.append(key, String(value));
		}
		const query = params.toString();
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/ha/changes${query ? `?${query}` : ""}`;
		const payload = await request<unknown>(url);
		return isRecord(payload) ? payload : {};
	}

	async function undoChange(id: string, changeId: string, force = false): Promise<Record<string, unknown>> {
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/ha/changes/${encodeURIComponent(changeId)}/undo`;
		try {
			const payload = await request<unknown>(url, { method: "POST", body: force ? { force: true } : {} });
			return { ok: true, ...(isRecord(payload) ? payload : {}) };
		} catch (error) {
			if (error instanceof VomeHomeError && [403, 404, 409, 502].includes(error.status)) {
				try {
					const parsed: unknown = JSON.parse(error.body);
					if (isRecord(parsed) && typeof parsed.error === "string") return { ok: false, status: error.status, ...parsed };
				} catch {
					// not JSON: fall through to the thrown error
				}
			}
			throw error;
		}
	}

	async function vomesyncPass(id: string): Promise<VomeSyncPass> {
		const url = `${INSTANCES_PATH}/${encodeURIComponent(id)}/vomesync-pass`;
		try {
			const payload = await request<unknown>(url, { method: "POST", body: {} });
			const record = isRecord(payload) ? payload : {};
			return {
				pass: typeof record.pass === "string" ? record.pass : undefined,
				expires_at: typeof record.expires_at === "number" ? record.expires_at : undefined,
				paying: true
			};
		} catch (error) {
			if (error instanceof VomeHomeError && error.status === 403) {
				let reason = "This account has no Vome plan.";
				try {
					const parsed: unknown = JSON.parse(error.body);
					if (isRecord(parsed) && typeof parsed.error === "string") reason = parsed.error;
				} catch {
					// not JSON: keep the plain reason
				}
				return { paying: false, error: reason };
			}
			throw error;
		}
	}

	return {
		isEnabled: () => config.vomehome.enabled,
		chap,
		vomesyncPass,
		rules,
		listChanges,
		undoChange,
		backups,
		fileUploadLink,
		listInstances,
		getInstance,
		restartInstance,
		deleteInstance,
		createGuestLink,
		getOnboarding,
		completeOnboarding,
		listGuestLinks,
		revokeGuestLink,
		createInstance,
		getLoginUrl
	};
}
