import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite, evaluateDomainWrite } from "../safety.js";
import { errorResult, jsonResult, runTool, type ToolContext } from "./helpers.js";
import { CONFIGURE_NOTE } from "./wsCommands.js";

/**
 * Calendar events in a calendar that allows editing (Local Calendar, CalDAV,
 * Google …).
 *
 * Creating a plain event goes through the calendar.create_event service, as
 * before, so it needs only Control. Changing or deleting one, and creating a
 * repeating one, is only in Home Assistant's WebSocket API, which Vome
 * treats as configuration (ha:config). Reading events stays with
 * ha_call_service calendar.get_events.
 */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const calendarSchema = z
	.string()
	.regex(/^calendar\.[a-z0-9_]+$/, "a calendar entity id such as calendar.family")
	.describe("The calendar entity, e.g. 'calendar.family'.");
const recurrenceSchema = {
	recurrence_id: z
		.string()
		.optional()
		.describe("For a repeating event: which occurrence (its recurrence_id from calendar.get_events)."),
	recurrence_range: z
		.enum(["THISANDFUTURE"])
		.optional()
		.describe("With recurrence_id: this occurrence and every later one.")
};

function eventBody(fields: {
	summary: string;
	start: string;
	end: string;
	description?: string;
	location?: string;
	rrule?: string;
}): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries({
			summary: fields.summary,
			dtstart: fields.start,
			dtend: fields.end,
			description: fields.description,
			location: fields.location,
			rrule: fields.rrule
		}).filter(([, v]) => v !== undefined)
	);
}

export function registerCalendarTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_set_calendar_event",
		{
			title: "Create or change calendar event",
			description:
				"Create a calendar event (leave uid out) or change one by uid. start and end are a date " +
				"('2026-12-24', all day; end is the day after) or a date and time ('2026-12-24T18:00:00+01:00'). " +
				"Changing an event replaces it, so give every field it should keep; read it first with " +
				"ha_call_service calendar.get_events. A plain new event needs Control (ha:write, as the " +
				"calendar.create_event service does). Changing one, or a new repeating one (rrule), uses Home " +
				"Assistant's WebSocket API and needs ha:config: 'Control + automations', set per key on vome.io.",
			inputSchema: {
				calendar: calendarSchema,
				uid: z.string().optional().describe("The event's uid (from calendar.get_events) to change it."),
				summary: z.string().min(1).describe("Title."),
				start: z.string().min(1),
				end: z.string().min(1),
				description: z.string().optional(),
				location: z.string().optional(),
				rrule: z.string().optional().describe("Repeat rule, e.g. 'FREQ=WEEKLY;BYDAY=MO'."),
				...recurrenceSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ calendar, uid, summary, start, end, description, location, rrule, recurrence_id, recurrence_range }) =>
			runTool(ctx.logger, "ha_set_calendar_event", async () => {
				const safety = ctx.instances.currentSafety();
				if (DATE_ONLY.test(start) !== DATE_ONLY.test(end)) {
					return errorResult("start and end must both be dates, or both dates with a time.");
				}
				if (!uid && !rrule) {
					const decision = evaluateDomainWrite("calendar", safety);
					if (!decision.allowed) {
						return errorResult(`Refused: ${decision.reason}`);
					}
					const allDay = DATE_ONLY.test(start);
					const data = Object.fromEntries(
						Object.entries({
							summary,
							description,
							location,
							...(allDay ? { start_date: start, end_date: end } : { start_date_time: start, end_date_time: end })
						}).filter(([, v]) => v !== undefined)
					);
					await ctx.rest.callService("calendar", "create_event", data, { entity_id: calendar });
					return jsonResult({
						created: true,
						calendar,
						summary,
						start,
						end,
						hint: "Its uid is in calendar.get_events, for changing or deleting it later."
					});
				}
				const decision = evaluateConfigWrite(safety);
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				const event = eventBody({ summary, start, end, description, location, rrule });
				if (!uid) {
					await ctx.rest.sendWsCommand({ type: "calendar/event/create", entity_id: calendar, event });
					return jsonResult({ created: true, calendar, event });
				}
				await ctx.rest.sendWsCommand({
					type: "calendar/event/update",
					entity_id: calendar,
					uid,
					event,
					...(recurrence_id ? { recurrence_id } : {}),
					...(recurrence_range ? { recurrence_range } : {})
				});
				return jsonResult({ updated: true, calendar, uid, event });
			})
	);

	server.registerTool(
		"ha_delete_calendar_event",
		{
			title: "Delete calendar event",
			description:
				"Delete a calendar event by uid (from calendar.get_events). For a repeating event, give " +
				"recurrence_id to delete one occurrence, with recurrence_range THISANDFUTURE for it and every " +
				"later one; without them the whole series goes. " +
				CONFIGURE_NOTE,
			inputSchema: {
				calendar: calendarSchema,
				uid: z.string().min(1).describe("The event's uid."),
				...recurrenceSchema
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ calendar, uid, recurrence_id, recurrence_range }) =>
			runTool(ctx.logger, "ha_delete_calendar_event", async () => {
				const decision = evaluateConfigWrite(ctx.instances.currentSafety());
				if (!decision.allowed) {
					return errorResult(`Refused: ${decision.reason}`);
				}
				await ctx.rest.sendWsCommand({
					type: "calendar/event/delete",
					entity_id: calendar,
					uid,
					...(recurrence_id ? { recurrence_id } : {}),
					...(recurrence_range ? { recurrence_range } : {})
				});
				return jsonResult({ deleted: true, calendar, uid, ...(recurrence_id ? { recurrence_id } : {}) });
			})
	);
}
