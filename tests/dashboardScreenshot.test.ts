import { createRequire } from "node:module";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { createBrokeredHaRestClient } from "../src/ha/brokeredClient.js";
import {
	DashboardRenderError,
	PLAYWRIGHT_MISSING,
	isCameraPath,
	isCameraWsType,
	renderDashboard,
	renderDashboardDirect,
	type DashboardScreenshot, isBlockedImagePath, cameraLinkedImages } from "../src/ha/dashboardRender.js";
import { HaApiError, type HaRestClient } from "../src/ha/restClient.js";
import { registerAllTools } from "../src/tools/index.js";
import { createInstanceManager } from "../src/vomehome/instances.js";
import { createNodeRedClient } from "../src/nodered/client.js";
import { createVomeHomeClient } from "../src/vomehome/client.js";
import { createUnavailableEsphomeClient } from "../src/esphome/client.js";
import type { ToolContext } from "../src/tools/helpers.js";

const logger = createLogger("error");
const BROKER_ENV = { VOMEHOME_API_URL: "https://vome.io", VOMEHOME_TOKEN: "vh_test", VOMEHOME_INSTANCE_ID: "srv-1" };

type Handler = (args: Record<string, unknown>) => Promise<any>;
class FakeServer {
	tools = new Map<string, Handler>();
	registerTool(name: string, _meta: unknown, handler: Handler) {
		this.tools.set(name, handler);
	}
	call(name: string, args: Record<string, unknown> = {}) {
		return this.tools.get(name)!(args);
	}
}

function harness(rest: Partial<HaRestClient>, env: Record<string, string> = {}) {
	const config = loadConfig({ HA_URL: "http://ha.local:8123", HA_TOKEN: "tok", ...env });
	const mockRest = rest as HaRestClient;
	const ctx: ToolContext = {
		config,
		logger,
		rest: mockRest,
		ws: {} as never,
		esphome: createUnavailableEsphomeClient() as never,
		nodered: createNodeRedClient(config, logger),
		vomehome: createVomeHomeClient(config, logger),
		instances: createInstanceManager(config, logger, mockRest)
	};
	const server = new FakeServer();
	registerAllTools(server as unknown as McpServer, ctx);
	return server;
}

const SHOT: DashboardScreenshot = {
	image: Buffer.from("png bytes").toString("base64"),
	mime_type: "image/png",
	width: 390,
	height: 844,
	dashboard: "dashboard-energy",
	view: "kitchen",
	theme: "dark",
	cameras: "hidden",
	blocked_camera_requests: 2,
	blocked_other_sites: 0,
	error_cards: ["Custom element does not exist: fancy-card"],
	notes: ['Camera and image pictures are blank: The API key "Claude" has not ticked camera under "Also allow sensitive devices".'],
	rendered_as: "Vome viewer (read-only)"
};

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("ha_dashboard_screenshot", () => {
	it("returns the picture as image content, with what it shows and what was held back", async () => {
		const dashboardScreenshot = vi.fn(async () => SHOT);
		const server = harness({ dashboardScreenshot });
		const result = await server.call("ha_dashboard_screenshot", {
			dashboard: "dashboard-energy",
			view: "kitchen",
			preset: "mobile",
			theme: "dark"
		});
		expect(dashboardScreenshot).toHaveBeenCalledWith({ dashboard: "dashboard-energy", view: "kitchen", preset: "mobile", theme: "dark" });
		expect(result.content[0]).toEqual({ type: "image", data: SHOT.image, mimeType: "image/png" });
		const text = result.content[1].text as string;
		expect(text).toMatch(/dashboard-energy\/kitchen at 390x844/);
		expect(text).toMatch(/read-only/);
		expect(text).toMatch(/Cameras hidden/);
		expect(text).toMatch(/has not ticked camera/);
		expect(text).toMatch(/fancy-card/);
	});

	it("passes a view number on as its path", async () => {
		const dashboardScreenshot = vi.fn(async () => SHOT);
		await harness({ dashboardScreenshot }).call("ha_dashboard_screenshot", { view: 0 });
		expect(dashboardScreenshot).toHaveBeenCalledWith({ view: "0" });
	});

	it("passes the broker's refusal on, so the agent can tell the owner what to change", async () => {
		const body = JSON.stringify({ error: 'The dashboard "dashboard-admin" is for administrators only ... Untick "Admin only"' });
		const dashboardScreenshot = vi.fn(async () => {
			throw new HaApiError("VomeHome broker refused", 409, body);
		});
		const result = await harness({ dashboardScreenshot }).call("ha_dashboard_screenshot", { dashboard: "dashboard-admin" });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/Admin only/);
	});

	it("says plainly when direct mode has no browser", async () => {
		const dashboardScreenshot = vi.fn(async () => {
			throw new DashboardRenderError("unavailable", PLAYWRIGHT_MISSING);
		});
		const result = await harness({ dashboardScreenshot }).call("ha_dashboard_screenshot", {});
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe(PLAYWRIGHT_MISSING);
	});

	it("is suggested after a dashboard save", async () => {
		const sendWsCommand = vi.fn(async () => null);
		const server = harness({ sendWsCommand }, { HA_ALLOW_WRITE: "true", HA_ALLOW_CONFIG_WRITE: "true" });
		const result = await server.call("ha_save_dashboard", { url_path: "dashboard-energy", config: { views: [] } });
		expect(result.content[0].text).toMatch(/ha_dashboard_screenshot/);
	});
});

describe("brokered dashboard screenshot", () => {
	it("POSTs the choices to the broker and returns its answer", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify(SHOT), { status: 200, headers: { "Content-Type": "application/json" } }));
		vi.stubGlobal("fetch", fetchMock);
		const shot = await createBrokeredHaRestClient(loadConfig(BROKER_ENV), logger).dashboardScreenshot({ dashboard: "dashboard-energy", preset: "mobile" });
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://vome.io/api/v1/instances/srv-1/ha/dashboard/screenshot");
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ dashboard: "dashboard-energy", preset: "mobile" });
		expect(shot.image).toBe(SHOT.image);
	});

	it("reports the broker's refusal with its reason", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: "This home is linked through the Vome relay and has no browser address through Vome" }), { status: 409 }))
		);
		await expect(createBrokeredHaRestClient(loadConfig(BROKER_ENV), logger).dashboardScreenshot({})).rejects.toThrow(/no browser address/);
	});
});

describe("direct-mode renderer guards", () => {
	it("recognises camera paths however they are spelt", () => {
		expect(isCameraPath("/api/camera_proxy/camera.door")).toBe(true);
		expect(isCameraPath("/api//camera_proxy/camera.door")).toBe(true);
		expect(isCameraPath("/api/camera_proxy%2Fcamera.door")).toBe(true);
		expect(isCameraPath("/api/hls/x/master_playlist.m3u8")).toBe(true);
		expect(isCameraPath("/api/image_proxy/image.doorbell")).toBe(false);
		expect(isBlockedImagePath("/api/image_proxy/image.doorbell", null)).toBe(true);
		expect(isBlockedImagePath("/api/image_proxy/image.doorbell?token=x", ["image.doorbell"])).toBe(true);
		expect(isBlockedImagePath("/api/image_proxy/image.vacuum_map", ["image.doorbell"])).toBe(false);
		expect(isCameraPath("/api/states")).toBe(false);
		expect(isCameraWsType("camera/stream", true)).toBe(true);
		expect(isCameraWsType("camera/stream", false)).toBe(false);
		expect(isCameraWsType("camera/webrtc/offer", false)).toBe(true);
	});

	const direct = { haUrl: "http://ha.local:8123", haToken: "tok", hosted: false, safety: { denyDomains: ["camera"] } };

	it("never renders on the hosted server", async () => {
		const load = vi.fn();
		await expect(renderDashboardDirect({ ...direct, hosted: true }, {}, load)).rejects.toThrow(/VomeHome/);
		expect(load).not.toHaveBeenCalled();
	});

	it("explains how to install the browser when it is missing", async () => {
		await expect(renderDashboardDirect(direct, {}, async () => null)).rejects.toThrow(PLAYWRIGHT_MISSING);
	});
});

// A real Chromium against a pretend Home Assistant, when one can be loaded:
// set PLAYWRIGHT_TEST_MODULE to a playwright(-core) package directory.
const require = createRequire(import.meta.url);
function testChromium(): any {
	const where = process.env.PLAYWRIGHT_TEST_MODULE;
	if (!where) return null;
	try {
		return require(where).chromium;
	} catch {
		return null;
	}
}
const chromium = testChromium();

describe.skipIf(!chromium)("direct-mode render in a real browser", () => {
	const fakeHome = require("./fixtures/fakeHome.cjs");
	const homes: Array<{ close: () => void }> = [];
	afterAll(() => homes.forEach((h) => h.close()));

	it("signs in with the token, blocks cameras and every other site", async () => {
		const home = await fakeHome.start();
		homes.push(home);
		const shot = await renderDashboard(
			chromium,
			{ baseUrl: home.origin, token: "my-own-token", blockCameras: true, settleMs: 200, timeoutMs: 15000 },
			{ width: 800, height: 600 }
		);
		expect(shot.mime_type).toBe("image/png");
		expect(home.seen.ws.find((m: any) => m.type === "auth").access_token).toBe("my-own-token");
		expect(home.seen.paths.some((p: string) => /camera_proxy|image_proxy/.test(p))).toBe(false);
		expect(home.seen.ws.some((m: any) => m.type === "camera/stream")).toBe(false);
		expect(home.seen.other).toEqual([]);
		expect(shot.blocked_camera_requests).toBeGreaterThanOrEqual(4);
		expect(shot.error_cards).toEqual(["Custom element does not exist: fancy-card"]);
	}, 30000);

	it("shows cameras when they are not denied", async () => {
		const home = await fakeHome.start();
		homes.push(home);
		await renderDashboard(chromium, { baseUrl: home.origin, token: "t", blockCameras: false, settleMs: 200, timeoutMs: 15000 }, {});
		expect(home.seen.paths.some((p: string) => p.startsWith("/api/camera_proxy/camera.door"))).toBe(true);
		expect(home.seen.other).toEqual([]);
	}, 30000);

	it("stops at the deadline", async () => {
		const home = await fakeHome.start();
		homes.push(home);
		const started = Date.now();
		await expect(
			renderDashboard(chromium, { baseUrl: home.origin, token: "t", blockCameras: true, timeoutMs: 3000 }, { dashboard: "slow" })
		).rejects.toMatchObject({ code: "timeout" });
		expect(Date.now() - started).toBeLessThan(6000);
	}, 30000);
});


describe("which images are camera pictures (direct mode)", () => {
	it("lists camera-integration, camera-device and snapshot-named images, not a vacuum map", () => {
		expect(
			cameraLinkedImages([
				{ entity_id: "camera.porch", device_id: "dev-porch", platform: "onvif" },
				{ entity_id: "image.porch_last_motion", device_id: "dev-porch", platform: "onvif" },
				{ entity_id: "image.front_door", device_id: "dev-bell", platform: "frigate" },
				{ entity_id: "image.hall_snapshot", device_id: null, platform: "template" },
				{ entity_id: "image.roborock_map", device_id: "dev-vac", platform: "roborock" },
				{ entity_id: "image.weather_radar", device_id: null, platform: "template", original_name: "Rain radar" }
			])
		).toEqual(["image.front_door", "image.hall_snapshot", "image.porch_last_motion"]);
	});
});
