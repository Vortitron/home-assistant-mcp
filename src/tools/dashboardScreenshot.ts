import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cameraLinkedImages, DashboardRenderError, PRESETS, SIDE_MAX, SIDE_MIN } from "../ha/dashboardRender.js";
import { errorResult, runTool, type ToolContext } from "./helpers.js";

/**
 * Seeing a dashboard. ha_view_snapshot says what a view holds; this shows
 * what it looks like, so an agent that has just edited cards can check the
 * result rather than guess.
 *
 * Through VomeHome, Vome renders it on its side signed in as the home's own
 * read-only "Vome viewer" user with a five-minute token, never as the
 * owner, and the picture needs only ha:read on that home. Camera pictures
 * are blank unless the API key has the Cameras tick, and the answer says so.
 */
export function registerDashboardScreenshotTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_dashboard_screenshot",
		{
			title: "Look at a dashboard",
			description:
				"A picture of one Home Assistant dashboard view, as a person would see it, returned as an image you can see. " +
				"Use it after ha_save_dashboard to check how your cards came out, or to see a dashboard before changing it. " +
				"Through VomeHome, Vome renders it as the home's read-only viewer (never as the owner) and needs only read access to the home; " +
				"camera pictures (cameras, and images that come from one) are blank unless the API key has the Cameras tick; other images, such as a vacuum map, show. The answer says which tick shows them. " +
				"Works through the Vome relay for hosted homes and for linked homes with a Vome address, with no port open. " +
				"Dashboards marked 'Admin only' cannot be shot. Direct mode needs Playwright's Chromium installed next to this server.",
			inputSchema: {
				dashboard: z
					.string()
					.regex(/^[a-z0-9_-]{1,64}$/)
					.optional()
					.describe("Dashboard url_path from ha_list_dashboards (default 'lovelace', the overview)."),
				view: z
					.union([z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.number().int().min(0).max(999)])
					.optional()
					.describe("The view's path or its number from 0 (default: the first view)."),
				preset: z
					.enum(["mobile", "tablet", "desktop"])
					.optional()
					.describe(
						`Window size: mobile ${PRESETS.mobile.width}x${PRESETS.mobile.height}, tablet ${PRESETS.tablet.width}x${PRESETS.tablet.height}, desktop ${PRESETS.desktop.width}x${PRESETS.desktop.height} (default).`
					),
				width: z.number().int().min(SIDE_MIN).max(SIDE_MAX).optional().describe("Window width in pixels; overrides the preset."),
				height: z.number().int().min(SIDE_MIN).max(SIDE_MAX).optional().describe("Window height in pixels; overrides the preset."),
				theme: z.enum(["light", "dark", "auto"]).optional().describe("Light or dark mode (default auto: the home's own)."),
				format: z.enum(["png", "jpeg"]).optional().describe("png (default, sharp text) or jpeg (smaller).")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ dashboard, view, preset, width, height, theme, format }) =>
			runTool(ctx.logger, "ha_dashboard_screenshot", async () => {
				const request = {
					...(dashboard ? { dashboard } : {}),
					...(view !== undefined ? { view: String(view) } : {}),
					...(preset ? { preset } : {}),
					...(width ? { width } : {}),
					...(height ? { height } : {}),
					...(theme ? { theme } : {}),
					...(format ? { format } : {})
				};
				// Direct mode renders here, so it tells the renderer which images are
				// camera pictures; through Vome the portal does that itself.
				if (!ctx.config.brokered && ctx.config.safety.denyDomains.includes("camera")) {
					try {
						Object.assign(request, { cameraImages: cameraLinkedImages(await ctx.ws.listEntities()) });
					} catch {
						// Unknown: every image picture stays held back.
					}
				}
				let shot;
				try {
					shot = await ctx.rest.dashboardScreenshot(request);
				} catch (error) {
					if (error instanceof DashboardRenderError) {
						return errorResult(error.message);
					}
					throw error;
				}
				const where = `${shot.dashboard ?? dashboard ?? "lovelace"}${shot.view ? `/${shot.view}` : ""}`;
				const lines = [
					`Dashboard ${where} at ${shot.width}x${shot.height}, theme ${shot.theme}` +
						(shot.rendered_as ? `, rendered as ${shot.rendered_as}` : "") +
						`. Cameras ${shot.cameras}.`
				];
				if (shot.error_cards?.length) {
					lines.push(`Cards showing an error: ${shot.error_cards.map((e) => `"${e}"`).join("; ")}.`);
				}
				for (const note of shot.notes ?? []) {
					lines.push(note);
				}
				return {
					content: [
						{ type: "image" as const, data: shot.image, mimeType: shot.mime_type },
						{ type: "text" as const, text: lines.join("\n") }
					]
				};
			})
	);
}
