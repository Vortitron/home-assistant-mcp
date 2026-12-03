/**
 * Vome's portal refuses a key that has made too many calls of one kind in an
 * hour (HTTP 429). An agent that is not told so plainly retries: one reading
 * a whole config tree, file by file, made about 2,280 refused calls between
 * 24 and 26 Nov 2026, because the refusal reached it as a cut-off HTML page.
 *
 * The portal now answers in JSON with the limit and the wait (and a
 * Retry-After header); this turns either into one sentence an agent acts on,
 * and names the way to get a whole config at once.
 */

const BULK_HINT =
	"For a copy of the whole configuration, take a backup (vomehome_list_backups, then " +
	"vomehome_backup_download_link) rather than reading it file by file.";

function waitWords(seconds: number): string {
	return seconds < 120 ? `${seconds} seconds` : `${Math.max(1, Math.round(seconds / 60))} minutes`;
}

/** The message for a 429, or undefined for any other status. */
export function rateLimitedMessage(status: number, body: string, retryAfterHeader: string | null): string | undefined {
	if (status !== 429) return undefined;
	let portalSays: string | undefined;
	let retry: number | undefined;
	try {
		const parsed = JSON.parse(body) as { error?: unknown; retry_after?: unknown };
		if (typeof parsed.error === "string") portalSays = parsed.error;
		if (typeof parsed.retry_after === "number") retry = parsed.retry_after;
	} catch {
		// An older portal answers with an HTML page: say it in our own words.
	}
	if (retry === undefined && retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())) {
		retry = Number(retryAfterHeader.trim());
	}
	const said =
		portalSays ??
		`Rate limit reached for this kind of call with this key.` +
			(retry !== undefined ? ` Try again in ${waitWords(retry)}.` : " Try again later (the limits are per hour).") +
			" Retrying sooner is refused the same way, so do not retry in a loop.";
	return `Vome refused the call (HTTP 429): ${said} ${BULK_HINT}`;
}
