import { createHash } from "node:crypto";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HaApiError } from "../ha/restClient.js";
import { errorResult } from "./helpers.js";

/**
 * An optional check that a config is still what the agent read.
 *
 * A save replaces the whole automation, script, scene or dashboard, so one
 * built from an old copy silently drops whatever somebody else changed since.
 * That is rare in a home with one person and one agent, so nothing is checked
 * unless the call asks: the reads give a `revision`, and a save given it as
 * `if_revision` reads once more first and stops if it differs.
 *
 * It narrows the gap, it does not close it: Home Assistant has no conditional
 * write, so a change landing between that read and the save still loses.
 */

/** Key order is not a difference: the same config can come back in another one. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, item]) => [key, canonical(item)])
		);
	}
	return value;
}

export function revisionOf(config: unknown): string {
	return createHash("sha256").update(JSON.stringify(canonical(config)) ?? "").digest("hex").slice(0, 12);
}

export const ifRevisionSchema = z
	.string()
	.optional()
	.describe(
		"Optional, usually not needed: the 'revision' from your read. The save is refused if it has changed since."
	);

/**
 * The refusal when the config is no longer at `expected`, or undefined when it
 * is, or when the call asked for no check. Costs a read only when asked.
 */
export async function changedSince(
	expected: string | undefined,
	readTool: string,
	read: () => Promise<unknown>
): Promise<CallToolResult | undefined> {
	if (!expected) return undefined;
	let current: string;
	try {
		current = revisionOf(await read());
	} catch (error) {
		if (!(error instanceof HaApiError && error.status === 404)) throw error;
		return errorResult(
			"Nothing was saved: it no longer exists, so it was deleted or renamed since you read it. " +
				"Ask the user before creating it again; leave out if_revision to do that."
		);
	}
	if (current === expected) return undefined;
	return errorResult(
		`Nothing was saved: it has changed since you read it (now revision ${current}, not ${expected}). ` +
			`Read it again with ${readTool} and make your change to that copy.`
	);
}
