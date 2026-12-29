/**
 * Hiding credentials in what Home Assistant sends back.
 *
 * Several replies carry one in plain text: the Supervisor's /discovery and
 * /services/mqtt (the broker's login), add-on options, and backup/config/info
 * (the key every backup is encrypted with, readable by a key that may only
 * read). They would land in an agent's context and transcript, so the value
 * becomes a marker; the name stays, and an empty value stays empty, so "is it
 * set?" can still be answered.
 *
 * Vome masks the same names on its side (portal/ha_ws_command.py); this copy
 * covers a direct connection. Keep them alike.
 */
export const REDACTED = "[redacted]";
const SECRET_KEY =
	/(?:password|passwd|passphrase|^pass$|secret|token|psk|apikey|privatekey|secretkey|accesskey|encryptionkey|networkkey|credentials?|cloudhookurl|cloudhookid)$/;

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
export function carriesRedaction(value: unknown): boolean {
	if (value === REDACTED) return true;
	if (Array.isArray(value)) return value.some(carriesRedaction);
	if (value && typeof value === "object") return Object.values(value).some(carriesRedaction);
	return false;
}

// What the owner wrote and an agent reads to change and save back: a masked
// value would be saved over the real one.
const WRITTEN_BY_THE_OWNER = /^(?:lovelace\/|automation\/config$|script\/config$)/;

/** What may be shown of a WebSocket command's reply. */
export function redactReply(type: string, value: unknown): { value: unknown; redacted: string[] } {
	return WRITTEN_BY_THE_OWNER.test(type) ? { value, redacted: [] } : redactSecrets(value);
}
