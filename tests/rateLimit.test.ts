import { afterEach, describe, expect, it, vi } from "vitest";
import { rateLimitedMessage } from "../src/rateLimit.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { createBrokeredHaRestClient } from "../src/ha/brokeredClient.js";

const FLASK_429 = "<!doctype html>\n<title>429 Too Many Requests</title>\n<h1>Too Many Requests</h1>\n<p>500 per 1 hour</p>";

describe("rateLimitedMessage", () => {
	it("is nothing for any other status", () => {
		expect(rateLimitedMessage(502, FLASK_429, null)).toBeUndefined();
	});

	it("passes on the portal's own sentence and points at a backup for bulk reads", () => {
		const body = JSON.stringify({
			error: "Rate limit reached (500 per 1 hour for this kind of call, per key). Try again in 12 minutes.",
			retry_after: 700
		});
		const text = rateLimitedMessage(429, body, "700") ?? "";
		expect(text).toMatch(/^Vome refused the call \(HTTP 429\): Rate limit reached \(500 per 1 hour/);
		expect(text).toMatch(/vomehome_backup_download_link/);
	});

	it("words an old portal's HTML page itself, with the wait from Retry-After", () => {
		const text = rateLimitedMessage(429, FLASK_429, "1500") ?? "";
		expect(text).toMatch(/Try again in 25 minutes\./);
		expect(text).toMatch(/do not retry in a loop/);
		expect(text).not.toMatch(/doctype/);
	});

	it("says the limits are per hour when nothing gives the wait", () => {
		expect(rateLimitedMessage(429, FLASK_429, null)).toMatch(/Try again later \(the limits are per hour\)/);
	});
});

describe("a 429 through the broker", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("reaches the agent as the sentence, not the HTML", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(FLASK_429, { status: 429, headers: { "Retry-After": "90" } }))
		);
		const client = createBrokeredHaRestClient(
			loadConfig({ VOMEHOME_API_URL: "https://vome.io", VOMEHOME_TOKEN: "vh_t", VOMEHOME_INSTANCE_ID: "srv-1" }),
			createLogger("error")
		);
		await expect(client.getStates()).rejects.toThrow(/HTTP 429.*Try again in 90 seconds/);
	});
});
