/**
 * Rendering a Home Assistant dashboard view to a picture.
 *
 * Through VomeHome this never runs here: the portal renders it on Vome's
 * side as the home's read-only "Vome viewer" user (never the owner), and
 * blocks camera pictures unless the API key has the Cameras tick.
 *
 * In direct mode (a raw HA_TOKEN on the user's own machine) this renders
 * with the user's own token in a headless Chromium, when Playwright is
 * installed where Node can find it. The same guards as Vome's renderer
 * (portal/screenshot/render.js in Vortitron/VomeHome):
 *
 * - same origin only: every request is fetched here with redirects off, so
 *   a card cannot make the browser open anything but Home Assistant;
 *   websockets to anywhere else are closed; WebRTC gets no UDP;
 * - cameras: with `camera` in HA_DENY_DOMAINS (the default in direct mode)
 *   camera and image pictures, streams and WebRTC offers are refused;
 * - one deadline for the whole render.
 */

export type ScreenshotPreset = "mobile" | "tablet" | "desktop";
export type ScreenshotTheme = "light" | "dark" | "auto";
export type ScreenshotFormat = "png" | "jpeg";

export interface DashboardScreenshotRequest {
	dashboard?: string;
	view?: string;
	preset?: ScreenshotPreset;
	width?: number;
	height?: number;
	theme?: ScreenshotTheme;
	format?: ScreenshotFormat;
	/**
	 * Direct mode only, filled in by the tool: the image entities that are
	 * camera pictures (cameraLinkedImages). Missing or null: every image
	 * picture is held back while cameras are.
	 */
	cameraImages?: string[] | null;
}

// The same rule as the portal's dashboard_screenshot.camera_linked_images:
// an image entity is a camera picture when it comes from a camera
// integration, sits on the same device as a camera, or is named like a
// snapshot. Others (a vacuum's map, a rain radar) are not.
const CAMERA_IMAGE_PLATFORMS = new Set([
	"abode", "amcrest", "arlo", "axis", "blink", "doorbird", "eufy_security", "eufylife_ble",
	"ezviz", "foscam", "frigate", "hikvision", "hikvisioncam", "ring", "nest", "onvif",
	"reolink", "synology_dsm", "tapo_control", "unifiprotect", "uvc", "yolink", "xiaomi_home",
	"dahua", "imou_life", "motioneye", "camera", "generic", "mjpeg", "ffmpeg", "go2rtc"
]);
const SNAPSHOT_WORDS = ["camera", "snapshot", "doorbell", "motion", "person", "face", "plate", "cam_", "_cam"];

export function cameraLinkedImages(
	rows: ReadonlyArray<{ entity_id: string; device_id?: string | null; platform?: string; name?: string | null; original_name?: string | null }>
): string[] {
	const cameraDevices = new Set(
		rows.filter((r) => r.entity_id.startsWith("camera.") && r.device_id).map((r) => r.device_id as string)
	);
	return rows
		.filter((r) => r.entity_id.startsWith("image."))
		.filter((r) => {
			const named = [r.entity_id, r.original_name ?? "", r.name ?? ""].join(" ").toLowerCase();
			return (
				CAMERA_IMAGE_PLATFORMS.has(r.platform ?? "") ||
				(r.device_id ? cameraDevices.has(r.device_id) : false) ||
				SNAPSHOT_WORDS.some((word) => named.includes(word))
			);
		})
		.map((r) => r.entity_id)
		.sort();
}

export interface DashboardScreenshot {
	/** Base64 image. */
	image: string;
	mime_type: string;
	width: number;
	height: number;
	dashboard: string;
	view: string | null;
	theme: string;
	cameras: "hidden" | "shown";
	blocked_camera_requests: number;
	blocked_other_sites: number;
	error_cards: string[];
	notes: string[];
	rendered_as?: string;
}

export const PRESETS: Record<ScreenshotPreset, { width: number; height: number }> = {
	mobile: { width: 390, height: 844 },
	tablet: { width: 768, height: 1024 },
	desktop: { width: 1280, height: 800 }
};
export const SIDE_MIN = 320;
export const SIDE_MAX = 2560;
export const RENDER_TIMEOUT_MS = 25_000;
const SETTLE_MS = 1500;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const CAMERA_PATH_PREFIXES = [
	"/api/camera_proxy/",
	"/api/camera_proxy_stream/",
	"/api/image_proxy_stream/",
	"/api/hls/",
	"/api/webrtc/",
	"/api/frigate/",
	"/api/unifiprotect/"
];
const ALWAYS_BLOCKED_PATH_PREFIXES = ["/api/camera_proxy_stream/", "/api/image_proxy_stream/"];
const CAMERA_WS_PREFIXES = ["camera/", "image/", "webrtc/", "web_rtc/", "frigate/"];
const ALWAYS_BLOCKED_WS_PREFIXES = ["camera/webrtc/", "camera/web_rtc_offer"];

export class DashboardRenderError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "DashboardRenderError";
		this.code = code;
	}
}

function normalisePath(pathname: string): string {
	let path = pathname;
	try {
		path = decodeURIComponent(pathname);
	} catch {
		// Compared as it is.
	}
	return path.replace(/\/{2,}/g, "/").toLowerCase();
}

export function isCameraPath(pathname: string): boolean {
	const path = normalisePath(pathname);
	return CAMERA_PATH_PREFIXES.some((prefix) => path.startsWith(prefix) || path === prefix.slice(0, -1));
}

const IMAGE_PROXY_PREFIX = "/api/image_proxy/";

/** An image entity's picture: held back when it is a camera picture, or when nobody could say (null). */
export function isBlockedImagePath(pathname: string, blockedImages: readonly string[] | null | undefined): boolean {
	const path = normalisePath(pathname);
	if (!(path.startsWith(IMAGE_PROXY_PREFIX) || path === IMAGE_PROXY_PREFIX.slice(0, -1))) {
		return false;
	}
	if (!Array.isArray(blockedImages)) {
		return true;
	}
	const entity = path.slice(IMAGE_PROXY_PREFIX.length).split(/[/?#]/)[0];
	return !entity || blockedImages.some((e) => e.toLowerCase() === entity);
}

function isAlwaysBlockedPath(pathname: string): boolean {
	const path = normalisePath(pathname);
	return ALWAYS_BLOCKED_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isCameraWsType(type: unknown, blockCameras: boolean): boolean {
	if (typeof type !== "string") return false;
	const lower = type.toLowerCase();
	if (ALWAYS_BLOCKED_WS_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
	return blockCameras && CAMERA_WS_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function resolveSize(request: DashboardScreenshotRequest): { width: number; height: number } {
	const preset = PRESETS[request.preset ?? "desktop"];
	return { width: request.width ?? preset.width, height: request.height ?? preset.height };
}

type Chromium = { launch: (options?: Record<string, unknown>) => Promise<any> };

/** Playwright's Chromium, or null when it is not installed where Node can find it. */
export async function loadChromium(): Promise<Chromium | null> {
	for (const name of ["playwright-core", "playwright"]) {
		try {
			const mod: any = await import(name);
			const chromium = mod.chromium ?? mod.default?.chromium;
			if (chromium) return chromium as Chromium;
		} catch {
			// Not installed under this name.
		}
	}
	return null;
}

export interface RenderTarget {
	baseUrl: string;
	token: string;
	blockCameras: boolean;
	/** Image entities that are camera pictures; null or missing: all of them. */
	blockedImages?: string[] | null;
	timeoutMs?: number;
	settleMs?: number;
}

function initScript(origin: string, token: string, theme: ScreenshotTheme): string {
	const tokens = JSON.stringify({
		hassUrl: origin,
		clientId: `${origin}/`,
		access_token: token,
		token_type: "Bearer",
		expires_in: 1800,
		refresh_token: ""
	});
	return `(() => {
	if (location.origin !== ${JSON.stringify(origin)}) return;
	try {
		const tokens = ${tokens};
		tokens.expires = Date.now() + 1800 * 1000;
		localStorage.setItem("hassTokens", JSON.stringify(tokens));
		localStorage.setItem("dockedSidebar", JSON.stringify("always_hidden"));
		${theme === "auto" ? "" : `localStorage.setItem("selectedTheme", JSON.stringify({ dark: ${theme === "dark"} }));`}
	} catch (e) {}
})();`;
}

const PAGE_STATE = `(() => {
	const found = { view: false, loading: false, login: false, errors: [], notFound: "" };
	const seen = new Set();
	const text = (el) => ((el.shadowRoot && el.shadowRoot.textContent) || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200);
	const walk = (root) => {
		if (!root || seen.has(root)) return;
		seen.add(root);
		for (const el of root.querySelectorAll("*")) {
			const tag = el.localName;
			if (tag === "ha-authorize") found.login = true;
			if (tag === "hui-view" || tag === "hui-panel-view" || tag === "hui-masonry-view" || tag === "hui-sections-view") found.view = true;
			if (tag === "hass-loading-screen" || tag === "ha-spinner" || tag === "ha-circular-progress") found.loading = true;
			if (tag === "hui-error-card" && found.errors.length < 5) found.errors.push(text(el));
			if (tag === "hass-error-screen" && !found.notFound) found.notFound = text(el) || "error";
			if (el.shadowRoot) walk(el.shadowRoot);
		}
	};
	walk(document);
	if (location.pathname.startsWith("/auth/authorize")) found.login = true;
	return found;
})()`;

interface PageState {
	view: boolean;
	loading: boolean;
	login: boolean;
	errors: string[];
	notFound: string;
}

/**
 * Render one view. Throws {@link DashboardRenderError} with a sentence for
 * the agent when it cannot.
 */
export async function renderDashboard(
	chromium: Chromium,
	target: RenderTarget,
	request: DashboardScreenshotRequest,
	launchArgs: string[] = []
): Promise<DashboardScreenshot> {
	const base = new URL(target.baseUrl);
	const origin = base.origin;
	const dashboard = request.dashboard || "lovelace";
	const view = request.view ?? "";
	const theme = request.theme ?? "auto";
	const format = request.format ?? "png";
	const { width, height } = resolveSize(request);
	const timeoutMs = target.timeoutMs ?? RENDER_TIMEOUT_MS;
	const settleMs = target.settleMs ?? SETTLE_MS;
	const started = Date.now();
	const deadline = started + timeoutMs;
	const stats = { blocked_camera_requests: 0, blocked_other_sites: 0 };
	const blocked = (pathname: string) =>
		isAlwaysBlockedPath(pathname) ||
		(target.blockCameras && (isCameraPath(pathname) || isBlockedImagePath(pathname, target.blockedImages)));

	const browser = await chromium.launch({
		headless: true,
		args: [
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			// Home Assistant on the LAN: the page is fulfilled from here, which
			// Chromium counts as public, and would then refuse its websocket to
			// a private address. Every request is already held to one origin.
			"--disable-features=LocalNetworkAccessChecks",
			...launchArgs
		]
	});
	let timer: NodeJS.Timeout | undefined;
	const work = (async (): Promise<DashboardScreenshot> => {
		const context = await browser.newContext({
			viewport: { width, height },
			deviceScaleFactor: 1,
			colorScheme: theme === "auto" ? "light" : theme,
			serviceWorkers: "block",
			acceptDownloads: false
		});
		await context.addInitScript(initScript(origin, target.token, theme));
		await context.route("**/*", async (route: any) => {
			let url: URL;
			try {
				url = new URL(route.request().url());
			} catch {
				await route.abort("blockedbyclient").catch(() => {});
				return;
			}
			if (url.origin !== origin) {
				stats.blocked_other_sites += 1;
				await route.abort("blockedbyclient").catch(() => {});
				return;
			}
			if (blocked(url.pathname)) {
				stats.blocked_camera_requests += 1;
				await route.abort("blockedbyclient").catch(() => {});
				return;
			}
			try {
				let next = url.href;
				for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
					const response = await route.fetch({ url: next, maxRedirects: 0, timeout: Math.max(deadline - Date.now(), 1) });
					const status: number = response.status();
					const location: string | undefined = response.headers().location;
					if (status < 300 || status >= 400 || !location) {
						await route.fulfill({ response });
						return;
					}
					const moved = new URL(location, next);
					if (moved.origin !== origin) {
						stats.blocked_other_sites += 1;
						break;
					}
					if (blocked(moved.pathname)) {
						stats.blocked_camera_requests += 1;
						break;
					}
					next = moved.href;
				}
				await route.abort("blockedbyclient").catch(() => {});
			} catch {
				await route.abort("failed").catch(() => {});
			}
		});
		await context.routeWebSocket(/.*/, (ws: any) => {
			const url = new URL(ws.url());
			const httpOrigin = `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}`;
			if (httpOrigin !== origin) {
				stats.blocked_other_sites += 1;
				ws.close();
				return;
			}
			const server = ws.connectToServer();
			ws.onMessage((message: string | Buffer) => {
				let parsed: any = null;
				if (typeof message === "string") {
					try {
						parsed = JSON.parse(message);
					} catch {
						parsed = null;
					}
				}
				const batch: any[] = Array.isArray(parsed) ? parsed : [parsed];
				if (parsed && batch.some((cmd) => cmd && isCameraWsType(cmd.type, target.blockCameras))) {
					stats.blocked_camera_requests += 1;
					for (const cmd of batch) {
						if (cmd && cmd.id !== undefined) {
							ws.send(JSON.stringify({
								id: cmd.id,
								type: "result",
								success: false,
								error: { code: "unauthorized", message: "Camera pictures are blocked for this screenshot." }
							}));
						}
					}
					return;
				}
				server.send(message);
			});
		});
		const page = await context.newPage();
		await page.goto(`${origin}/${dashboard}${view ? `/${view}` : ""}`, {
			waitUntil: "domcontentloaded",
			timeout: Math.max(deadline - Date.now(), 1000)
		});
		let state: PageState | null = null;
		while (Date.now() < deadline - settleMs - 500) {
			state = (await page.evaluate(PAGE_STATE).catch(() => null)) as PageState | null;
			if (state?.login) {
				throw new DashboardRenderError("sign_in_refused", "Home Assistant did not accept the token and showed its login page.");
			}
			if (state?.notFound) {
				throw new DashboardRenderError("not_found", `Home Assistant could not show that dashboard: ${state.notFound}`);
			}
			if (state?.view && !state.loading) break;
			await page.waitForTimeout(150);
		}
		if (!state?.view) {
			throw new DashboardRenderError("timeout", "The dashboard did not finish loading in time.");
		}
		await page.waitForLoadState("networkidle", { timeout: Math.max(Math.min(settleMs * 2, deadline - Date.now() - 300), 1) }).catch(() => {});
		if (settleMs) await page.waitForTimeout(Math.min(settleMs, Math.max(deadline - Date.now() - 300, 0)));
		state = ((await page.evaluate(PAGE_STATE).catch(() => null)) as PageState | null) ?? state;
		let type: ScreenshotFormat = format;
		let image: Buffer = await page.screenshot({ type, quality: type === "jpeg" ? 80 : undefined, animations: "disabled", caret: "hide" });
		if (image.length > MAX_IMAGE_BYTES && type === "png") {
			type = "jpeg";
			image = await page.screenshot({ type, quality: 70, animations: "disabled", caret: "hide" });
		}
		if (image.length > MAX_IMAGE_BYTES) {
			throw new DashboardRenderError("too_large", "The picture came out too large; ask for a smaller size.");
		}
		return {
			image: image.toString("base64"),
			mime_type: type === "jpeg" ? "image/jpeg" : "image/png",
			width,
			height,
			dashboard,
			view: view || null,
			theme,
			cameras: target.blockCameras ? "hidden" : "shown",
			error_cards: state?.errors ?? [],
			notes: [],
			...stats
		};
	})();
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new DashboardRenderError("timeout", `The render took longer than ${Math.round(timeoutMs / 1000)} seconds.`)),
			timeoutMs
		);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
		work.catch(() => {});
		await browser.close().catch(() => {});
	}
}

/** What the direct-mode client needs from the configuration. */
export interface DirectRenderConfig {
	haUrl: string;
	haToken: string;
	hosted: boolean;
	safety: { denyDomains: readonly string[] };
}

export const PLAYWRIGHT_MISSING =
	"Dashboard screenshots in direct mode need Playwright's Chromium on this machine, and it is not installed " +
	"where this server can load it. Install it next to the MCP server (for a global install: " +
	"`npm install -g playwright-core && npx playwright install chromium-headless-shell`), then restart the server. " +
	"Through VomeHome you need nothing installed: Vome renders the dashboard as the home's read-only viewer.";

/**
 * Direct mode: render with the user's own Home Assistant token, on the
 * user's own machine. Never on the hosted server, whose machine is not the
 * user's.
 */
export async function renderDashboardDirect(
	config: DirectRenderConfig,
	request: DashboardScreenshotRequest,
	load: () => Promise<Chromium | null> = loadChromium
): Promise<DashboardScreenshot> {
	if (config.hosted) {
		throw new DashboardRenderError("unavailable", "Dashboard screenshots on the hosted server go through VomeHome.");
	}
	const chromium = await load();
	if (!chromium) {
		throw new DashboardRenderError("unavailable", PLAYWRIGHT_MISSING);
	}
	const blockCameras = config.safety.denyDomains.includes("camera");
	const { cameraImages, ...asked } = request;
	const shot = await renderDashboard(
		chromium,
		{ baseUrl: config.haUrl, token: config.haToken, blockCameras, blockedImages: cameraImages ?? null },
		asked
	);
	if (blockCameras) {
		shot.notes.push(
			(Array.isArray(cameraImages)
				? "Camera pictures are blank (other images show)"
				: "Camera and image pictures are blank (the entity registry could not be read to tell them apart)") +
				": camera is in HA_DENY_DOMAINS (the default in direct mode). Take it out of HA_DENY_DOMAINS to show them."
		);
	}
	if (shot.blocked_other_sites) {
		shot.notes.push(
			`${shot.blocked_other_sites} request(s) to other websites were not loaded: the renderer only talks to Home Assistant.`
		);
	}
	return shot;
}
