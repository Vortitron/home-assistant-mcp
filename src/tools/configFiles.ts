import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { evaluateConfigWrite } from "../safety.js";
import { HaApiError, HaRestartingError } from "../ha/restClient.js";
import { explainRestart } from "../ha/restart.js";
import { errorResult, jsonResult, runTool, textResult, type ToolContext } from "./helpers.js";
import {
	COMPONENT_MAX_ENTRIES,
	DEFAULT_LIST_LIMIT,
	listingQuery,
	shapeHomeListing,
	type ComponentListing
} from "./configListing.js";
import { refuseWrongHome } from "./instanceStamp.js";
import { userAgent } from "../version.js";
import { rateLimitedMessage } from "../rateLimit.js";

/**
 * Files under Home Assistant's config directory — configuration.yaml and its
 * neighbours.
 *
 * A hosted Home Assistant has no SSH and no host shell, so anything with no UI
 * equivalent could only be edited through a file-editor add-on in a browser.
 * Every "add this to your configuration.yaml" instruction therefore became a
 * manual step for the owner, however capable the agent was.
 *
 * Gated on its own `ha:files` scope, which covers **reads as well as writes**:
 * configuration.yaml and secrets.yaml are where a home's credentials live, so a
 * monitoring token must not be able to fetch them. That also means file access
 * can be withheld — or removed later — without giving up automation editing.
 *
 * Confinement is enforced on the component running in the home: it resolves the
 * path inside the config directory before checking containment, so a symlink
 * pointing out is refused as well as `..`, and Home Assistant's internal
 * `.storage` is never served.
 */

const NEEDS_RELAY =
	"Config files are served by the Vome component running on the home, so this " +
	"needs a VomeHome relay-connected Home Assistant. A hosted instance without the " +
	"Vome add-on has no route to its own files.";

export type FileEncoding = "utf8" | "base64";

async function filesRequest<T>(
	ctx: ToolContext,
	path: string,
	init: { method: "GET" | "POST"; body?: Record<string, unknown> },
	area: "files" | "media" = "files"
): Promise<T> {
	if (!ctx.config.brokered) {
		throw new Error(NEEDS_RELAY);
	}
	const instanceId = ctx.instances.activeId();
	const url =
		`${ctx.config.vomehome.apiUrl}/api/v1/instances/` +
		`${encodeURIComponent(instanceId)}/ha/${area}${path}`;
	const response = await fetch(url, {
		method: init.method,
		headers: {
			Authorization: `Bearer ${ctx.config.vomehome.token}`,
			"User-Agent": userAgent(),
			"Content-Type": "application/json"
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body)
	});
	const text = await response.text();
	if (!response.ok) {
		const message =
			rateLimitedMessage(response.status, text, response.headers.get("retry-after")) ??
			`${init.method} ${path} failed (${response.status}): ${text.slice(0, 400)}`;
		// Files ride the same route as everything else, so a restart fails
		// them the same way; say so rather than show the relay's 502.
		const explained = await explainRestart(new HaApiError(message, response.status, text), () => ctx.rest.getConfig());
		throw explained instanceof HaRestartingError ? explained : new Error(message);
	}
	return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * A component from before an operation existed refuses it by name; the portal
 * marks that `update_required: "component"`. `"relay"` means Vome's own
 * relay service is behind, and nothing in the home needs changing.
 */
const OLD_COMPONENT = /non-allowlisted|update_required"?\s*:\s*"component"/i;
const OLD_RELAY = /update_required"?\s*:\s*"relay"/i;
const RELAY_BEHIND =
	"Vome's relay service does not support this yet. Nothing in the home needs changing; " +
	"it works once Vome's next update is out.";

const IMAGE_TYPES: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp"
};

/** The image MIME type a media file's name implies, or null for anything else. */
export function imageTypeFor(path: string): string | null {
	const extension = path.split(".").pop()?.toLowerCase() ?? "";
	return IMAGE_TYPES[extension] ?? null;
}

/** Current contents of a file, or null when it does not exist yet. */
export async function readIfExists(
	ctx: ToolContext,
	path: string,
	encoding: FileEncoding
): Promise<string | null> {
	try {
		const result = await filesRequest<{ content?: string }>(
			ctx,
			`/read?path=${encodeURIComponent(path)}&encoding=${encoding}`,
			{ method: "GET" }
		);
		return result?.content ?? "";
	} catch {
		// Missing, unreadable, or not text at this encoding. Either way there is
		// nothing to restore to, which the caller is told rather than left to infer.
		return null;
	}
}

export function writeConfigFile(
	ctx: ToolContext,
	path: string,
	content: string,
	encoding: FileEncoding
): Promise<Record<string, unknown>> {
	return filesRequest<Record<string, unknown>>(
		ctx,
		`/write?path=${encodeURIComponent(path)}`,
		{ method: "POST", body: { content, encoding } }
	);
}

/** Home Assistant reports `result: "valid"` when the configuration checks out. */
function isValid(check: { result?: string; errors?: string | null }): boolean {
	return check?.result === "valid" && !check?.errors;
}

/**
 * Write, then check the configuration and put the old contents back if the
 * write broke it. Shared by the whole-file write and the in-place edit.
 */
async function writeAndVerify(
	ctx: ToolContext,
	path: string,
	content: string,
	fileEncoding: FileEncoding,
	previous: string | null,
	shouldVerify: boolean,
	extra: Record<string, unknown> = {}
): Promise<CallToolResult> {
	const result = { ...extra, ...(await writeConfigFile(ctx, path, content, fileEncoding)) };
	if (!shouldVerify) {
		return jsonResult({
			...result,
			verified: false,
			next: "Run ha_check_config when the set of files is complete."
		});
	}

	const check = await ctx.rest.checkConfig();
	if (isValid(check)) {
		return jsonResult({
			...result,
			verified: true,
			next: "Restart Home Assistant, or reload the relevant domain, to apply it."
		});
	}

	if (previous === null) {
		// Nothing to restore to. A brand-new file usually cannot break the
		// configuration unless something !includes it, so leaving it is
		// less surprising than deleting a file the caller just asked for.
		return jsonResult({
			...result,
			verified: false,
			rolled_back: false,
			errors: check.errors,
			note:
				"The configuration does not check out, and this file was new so there was " +
				"nothing to restore. It is left in place. If something !includes it, fix or " +
				"remove it before restarting Home Assistant."
		});
	}

	await writeConfigFile(ctx, path, previous, fileEncoding);
	const after = await ctx.rest.checkConfig();
	return jsonResult({
		...extra,
		path,
		written: false,
		verified: false,
		rolled_back: true,
		errors: check.errors,
		// Distinguishing these two matters: rolling back an edit that was
		// *fixing* a pre-existing fault, and blaming the caller for it,
		// would send an agent hunting for a mistake it did not make.
		already_invalid_before_this_edit: !isValid(after),
		note: isValid(after)
			? "The change broke the configuration, so the file was put back as it was."
			: "The configuration was already failing this check before this edit. The " +
				"file was still put back. If you are fixing it in stages, write again " +
				"with verify=false and check at the end."
	});
}

/**
 * Refuses a write aimed at a home other than the one this session targets, or
 * one the local config-write guard forbids; null when it may go ahead.
 *
 * Say which house, and be told if it is not the one you think.
 *
 * The active instance is ambient session state, and ambient state drifts: a
 * transport reconnect can resume a *different* conversation's choice (the
 * memory is keyed only as far as the client's name), and nothing in the write
 * path ever said so.
 *
 * On 2026-09-18 that put a Vome boilerplate configuration.yaml over a live
 * customer's real Home Assistant. The agent had selected the demo VM, had
 * checked it was selected, and its writes went to the house next door — 5 KB
 * of their config, the packages include and every YAML-defined helper,
 * replaced by 790 bytes of ours. Two full restarts followed before anyone
 * noticed.
 *
 * No amount of transport bookkeeping can reliably tell two conversations
 * apart, so this does not try. It makes the caller name the target and
 * refuses when belief and reality disagree — which is precisely the state
 * that did the damage. Cheap to satisfy, and it fails loudly instead of
 * destructively. Only where there is more than one house to confuse: a direct
 * connection has exactly one Home Assistant and no ambient instance to drift,
 * so the check would be friction with nothing to catch, and a
 * session that reaches a single home may leave instance_id out altogether
 * (instanceStamp.ts, writeTarget).
 *
 * Since 0.17 the named instance is also where the call goes: the tool wrapper
 * (instanceStamp.ts) routes it there for this call only, so belief and reality
 * cannot disagree. The check stays as defence in depth for a handler run
 * without the wrapper.
 */
function refuseFileWrite(
	ctx: ToolContext,
	instanceId: string | undefined,
	noun: string,
	nothing = "Nothing was written."
): CallToolResult | null {
	const wrongHome = refuseWrongHome(ctx, instanceId, noun, nothing);
	if (wrongHome) return wrongHome;
	const decision = evaluateConfigWrite(ctx.instances.currentSafety());
	if (!decision.allowed) {
		return errorResult(`Refused: ${decision.reason}`);
	}
	return null;
}

/**
 * The checked write both ha_write_config_file and ha_upload_file go through:
 * capture what is there now (when verifying), write, check, roll back.
 */
async function writeChecked(
	ctx: ToolContext,
	path: string,
	content: string,
	fileEncoding: FileEncoding,
	shouldVerify: boolean,
	extra: Record<string, unknown> = {}
): Promise<CallToolResult> {
	// Captured before the write so the file can be put back. A file that does
	// not exist yet reads as null, and there is nothing to restore to.
	const previous = shouldVerify ? await readIfExists(ctx, path, fileEncoding) : null;
	return writeAndVerify(ctx, path, content, fileEncoding, previous, shouldVerify, extra);
}

/** What the file write endpoints accept in one go. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** How much of a file is looked at when deciding whether it is text. */
const SNIFF_BYTES = 8192;

/**
 * The file's bytes as the write endpoint wants them: UTF-8 text when they are
 * valid UTF-8 and do not look binary, base64 otherwise.
 *
 * "Look binary" is a NUL byte anywhere, or more than one in ten of the first
 * 8 KB being control characters other than tab, newline, carriage return,
 * form feed, vertical tab and escape (ANSI colour in a log is still text).
 * A byte-order mark is kept, so what lands on the home is byte-for-byte what
 * was on disk.
 */
export function encodeForUpload(bytes: Uint8Array): { encoding: FileEncoding; content: string } {
	const asBase64 = (): { encoding: FileEncoding; content: string } => ({
		encoding: "base64",
		content: Buffer.from(bytes).toString("base64")
	});
	if (bytes.includes(0)) {
		return asBase64();
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return asBase64();
	}
	const head = text.slice(0, SNIFF_BYTES);
	let controls = 0;
	for (let i = 0; i < head.length; i++) {
		const code = head.charCodeAt(i);
		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c && code !== 0x0b && code !== 0x1b) || code === 0x7f) {
			controls++;
		}
	}
	if (head.length > 0 && controls / head.length > 0.1) {
		return asBase64();
	}
	return { encoding: "utf8", content: text };
}

/** `~/x` → the home directory; anything relative → against `cwd`. */
export function resolveLocalPath(localPath: string, cwd: string = process.cwd()): string {
	const trimmed = localPath.trim();
	if (trimmed === "~" || trimmed.startsWith("~/")) {
		return resolvePath(homedir(), trimmed.slice(2));
	}
	return resolvePath(cwd, trimmed);
}

type LocalUpload =
	| { ok: true; resolved: string; bytes: number; encoding: FileEncoding; content: string }
	| { ok: false; message: string };

/**
 * Reads a file from this process's own disk for upload, or says why not.
 *
 * `lead` opens every refusal ("Nothing uploaded", "Nothing saved") and
 * `argName` names the argument the path came from, so a tool other than
 * ha_upload_file (esphome_save_config's yaml_path) can share the same
 * resolution, checks and 2 MiB cap and still speak in its own terms.
 */
export async function readLocalUpload(
	localPath: string,
	cwd: string = process.cwd(),
	options: { lead?: string; argName?: string } = {}
): Promise<LocalUpload> {
	const lead = options.lead ?? "Nothing uploaded";
	const argName = options.argName ?? "local_path";
	const resolved = resolveLocalPath(localPath, cwd);
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(resolved);
	} catch (error) {
		const code = (error as { code?: string }).code;
		return {
			ok: false,
			message:
				code === "ENOENT"
					? `${lead}: ${resolved} does not exist (${argName} is resolved against ${cwd}).`
					: `${lead}: could not read ${resolved} (${code ?? String(error)}).`
		};
	}
	if (!info.isFile()) {
		return { ok: false, message: `${lead}: ${resolved} is not a regular file.` };
	}
	if (info.size > MAX_UPLOAD_BYTES) {
		return {
			ok: false,
			message:
				`${lead}: ${resolved} is ${info.size} bytes, over the ${MAX_UPLOAD_BYTES}-byte ` +
				`(2 MiB) limit for one file. Split it, compress it, or serve it from somewhere else.`
		};
	}
	const bytes = await readFile(resolved);
	// Checked again: the file can grow between stat and read.
	if (bytes.length > MAX_UPLOAD_BYTES) {
		return {
			ok: false,
			message: `${lead}: ${resolved} is over the ${MAX_UPLOAD_BYTES}-byte (2 MiB) limit.`
		};
	}
	return { ok: true, resolved, bytes: bytes.length, ...encodeForUpload(bytes) };
}

/** The Vome REST endpoint that writes one file into the home's config directory. */
export function restFileWriteUrl(apiUrl: string, instanceId: string, path: string): string {
	return (
		`${apiUrl}/api/v1/instances/${encodeURIComponent(instanceId || "<instance id>")}` +
		`/ha/files/write?path=${encodeURIComponent(path)}`
	);
}

/** A path as one shell word, whatever it holds. */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The hosted server's answer to "upload this file from my machine": a link
 * from the portal that writes ``path`` when the file is POSTed to it, and the
 * one curl that does it. The agent has the file but, on the hosted (OAuth)
 * connection, no API key, so the REST route alone was a dead end (Dec 2026
 * feedback: "ha_upload_file can't read local files on the hosted connection").
 * A portal without upload links, or a home it cannot write to, gets
 * ``fallback``: the REST route, which works for anyone who has a key.
 */
export async function hostedUploadLink(
	ctx: ToolContext,
	instanceId: string,
	path: string,
	localPath: string,
	fallback: string,
	after?: string
): Promise<CallToolResult> {
	let link: { url: string; expires_at?: number; max_bytes?: number };
	try {
		link = await ctx.vomehome.fileUploadLink(instanceId, path);
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		return errorResult(`${fallback}\n\n(No upload link could be made: ${why})`);
	}
	const minutes = link.expires_at ? Math.max(1, Math.round((link.expires_at * 1000 - Date.now()) / 60000)) : 5;
	return jsonResult({
		uploaded: false,
		next:
			"This is the hosted Vome MCP, which cannot see your files. Run the command below where the file is " +
			`(a shell on your machine), straight away. It needs no key: the link writes only '${path}' on this home, ` +
			`works once and expires in ${minutes} minutes. It answers with JSON; a 'path' and 'bytes' in it mean the ` +
			"file is written. If it fails, call this tool again for a new link.",
		run: `curl -sS --data-binary @${shellQuote(localPath)} -H 'Content-Type: application/octet-stream' ${shellQuote(link.url)}`,
		path,
		max_bytes: link.max_bytes ?? null,
		...(after ? { after } : {})
	});
}

/**
 * ha_upload_file on the hosted server for a YAML file. Upload links never
 * write YAML (portal files_proxy_api.py, 7 Dec 2026): anyone holding a link
 * could use it, and configuration.yaml decides how the home runs. YAML is
 * text, so the agent can read it and send it as ha_write_config_file's
 * content, which is checked and put back if it breaks the configuration.
 */
export function hostedYamlUploadMessage(path: string, localPath: string): string {
	return (
		"Nothing uploaded: on the hosted Vome MCP an upload link never writes YAML. Read " +
		`${localPath} where it is and send its text with ha_write_config_file (path '${path}', content = the ` +
		"file's text). That also runs Home Assistant's configuration check and puts the old file back if the " +
		"change breaks it. For a change to part of an existing file, ha_edit_config_file sends only the edit."
	);
}

/**
 * What ha_upload_file says on the hosted server, where "local" is Vome's
 * machine, not the agent's: the same upload over the REST API, which the
 * agent can run from where the file is.
 */
export function hostedUploadMessage(apiUrl: string, instanceId: string, path: string, localPath: string): string {
	const url = restFileWriteUrl(apiUrl, instanceId, path);
	return [
		"Nothing uploaded: this is the hosted Vome MCP. It runs on Vome's servers, so it cannot see files " +
			"on your machine, and ha_upload_file only reads the disk of the machine the MCP runs on.",
		"",
		"Upload the file over the Vome REST API from the machine that has it (the API key needs ha:files):",
		"",
		`  curl -X POST "${url}" \\`,
		'    -H "Authorization: Bearer $VOMEHOME_TOKEN" \\',
		`    -F "file=@${localPath}"`,
		"",
		"If that multipart form is refused (an older portal), send JSON instead, which works today:",
		"",
		`  base64 < "${localPath}" | tr -d '\\n' | jq -Rs '{content: ., encoding: "base64"}' | \\`,
		`    curl -X POST "${url}" -H "Authorization: Bearer $VOMEHOME_TOKEN" \\`,
		'    -H "Content-Type: application/json" --data @-',
		"",
		'The JSON body is {"content": "<base64 of the bytes>", "encoding": "base64"}, or {"content": "<text>"} ' +
			"for UTF-8 text. One file may be at most 2 MiB. A file sent this way is not run through Home " +
			"Assistant's configuration check, so run ha_check_config afterwards if it is YAML. For a small text " +
			"file, ha_write_config_file (or ha_edit_config_file for a change to an existing one) works from here."
	].join("\n");
}

/** The listing arguments both folder tools take; the home applies them to the whole folder. */
function listingArgs() {
	return {
		glob: z
			.string()
			.max(200)
			.optional()
			.describe(
				"Only entries matching this pattern, case-insensitive. Without a '/' it matches the name " +
					"('*.yaml', 'web-2026-12-07*'); with one, the path ('**/*.html'). Supports * ? ** and {a,b}. " +
					"Applies to this folder's entries only; it does not search subfolders."
			),
		sort: z
			.enum(["name", "newest", "oldest"])
			.optional()
			.describe(
				"'name' (default): folders first, then A-Z. 'newest' or 'oldest': by last-modified time, " +
					"for finding the latest snapshot or log. Each entry carries its 'modified' time."
			),
		offset: z
			.number()
			.int()
			.min(0)
			.optional()
			.describe("Skip this many (matching) entries; use next_offset from the previous reply."),
		limit: z
			.number()
			.int()
			.positive()
			.max(COMPONENT_MAX_ENTRIES)
			.optional()
			.describe(`Entries to return (default ${DEFAULT_LIST_LIMIT}, at most ${COMPONENT_MAX_ENTRIES}).`)
	};
}

/** An image file as something the caller can look at, with its path beside it. */
function imageResult(data: string, mimeType: string, path: string): CallToolResult {
	return {
		content: [
			{ type: "image" as const, data, mimeType },
			{ type: "text" as const, text: path }
		]
	};
}

export function registerConfigFileTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_list_config_files",
		{
			title: "List files in the config directory",
			description:
				"List a directory under Home Assistant's config directory. Omit 'path' for the root, " +
				"where configuration.yaml lives. One folder at a time, folders first: the reply gives " +
				"total_entries, total_bytes (this folder's own files; subfolders are not counted) and " +
				"pages with offset/limit.\n\n" +
				"'glob' and sort='newest' apply to the whole folder before it is paged, so in a folder " +
				"of thousands of snapshots, sort='newest' with limit=10 gives the ten latest. (A home on " +
				"a Vome app older than 0.3.87 lists only its first 500 entries by name, and the reply " +
				"says so.)\n\n" +
				"Requires the ha:files scope, which covers reads as well as writes because these files " +
				"hold credentials. Home Assistant's internal .storage is never listed.",
			inputSchema: {
				path: z
					.string()
					.optional()
					.describe("Directory relative to the config root, e.g. 'packages'. Omit for the root."),
				...listingArgs()
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ path, glob, sort, offset, limit }) =>
			runTool(ctx.logger, "ha_list_config_files", async () => {
				const options = { glob, sort, offset, limit };
				const listing = await filesRequest<ComponentListing>(ctx, `/list${listingQuery(path, options)}`, {
					method: "GET"
				});
				return jsonResult(shapeHomeListing(listing, path ?? "", options));
			})
	);

	server.registerTool(
		"ha_read_config_file",
		{
			title: "Read a config file",
			description:
				"Read a file under Home Assistant's config directory — configuration.yaml, a package, an " +
				"included YAML file, or (with encoding='base64') a packaged binary asset such as an icon " +
				"or a data file a custom integration ships. A JPEG, PNG, GIF or WebP comes back as an " +
				"image you can look at (a snapshot saved under /config, say), whatever the encoding.\n\n" +
				"Read this before writing it: ha_write_config_file replaces the whole file, so the way " +
				"to add a section is read, append, write back. Requires the ha:files scope.",
			inputSchema: {
				path: z.string().describe("File relative to the config root, e.g. 'configuration.yaml'."),
				encoding: z
					.enum(["utf8", "base64"])
					.optional()
					.describe(
						"'utf8' (default) for text; 'base64' for a binary file, which otherwise fails " +
							"with 'not UTF-8 text'."
					)
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ path, encoding }) =>
			runTool(ctx.logger, "ha_read_config_file", async () => {
				const imageType = imageTypeFor(path);
				const fileEncoding: FileEncoding = imageType ? "base64" : encoding ?? "utf8";
				const result = await filesRequest<{ content?: string; encoding?: string }>(
					ctx,
					`/read?path=${encodeURIComponent(path)}&encoding=${fileEncoding}`,
					{ method: "GET" }
				);
				if (imageType) {
					return imageResult(result?.content ?? "", imageType, path);
				}
				if (fileEncoding === "base64") {
					return jsonResult({ path, encoding: "base64", content: result?.content ?? "" });
				}
				return textResult(result?.content ?? "");
			})
	);

	server.registerTool(
		"ha_write_config_file",
		{
			title: "Write a config file",
			description:
				"Write a file under Home Assistant's config directory. Defaults to UTF-8 text; pass " +
				"encoding='base64' to write a binary file (an icon, a data file a custom integration " +
				"ships) — content is then the base64 of the bytes, not the bytes themselves.\n\n" +
				"**This edit is checked and reversible.** After the write, Home Assistant's own " +
				"configuration check runs, and if it fails the previous contents are put straight " +
				"back — a bad edit cannot leave Home Assistant unable to start. The result says " +
				"whether it was verified and whether it was rolled back. Editing configuration.yaml " +
				"this way is the normal, supported route for a home the user has authorised; it is " +
				"how a hosted install is configured at all, since there is no SSH into one. " +
				"(check_config only ever validates YAML, so it says nothing about a binary write; " +
				"verify defaults to off for encoding='base64' for that reason.)\n\n" +
				"**It replaces the entire file** — read it first with ha_read_config_file and send " +
				"back the full content with your change applied, or you will delete everything else " +
				"in it.\n\n" +
				"Pass verify=false when writing several files that are only valid together, then call " +
				"ha_check_config yourself at the end.\n\n" +
				"A successful write does not apply the change: restart Home Assistant, or reload the " +
				"relevant domain, for it to take effect.\n\n" +
				"Requires the ha:files scope. Prefer a purpose-built tool where one exists: helpers via " +
				"ha_set_helper and automations via ha_set_automation both apply immediately and cannot " +
				"break startup. For a file that is already on disk (a web page, an image, a large file), " +
				"use ha_upload_file instead of pasting its contents here.",
			inputSchema: {
				instance_id: z
					.string()
					.optional()
					.describe(
						"The instance this write is for (as listed by vomehome_list_instances). Required when this key " +
							"reaches more than one home; with only one in reach it defaults to that one, and the reply's stamp " +
							"says so. It routes this call to that home (this call only; the session's active instance is " +
							"unchanged), so the write never lands on whichever home the session happens to be on. An unknown id is refused."
					),
				path: z.string().describe("File relative to the config root, e.g. 'configuration.yaml'."),
				content: z.string().describe("The complete new contents of the file (base64 if encoding='base64')."),
				encoding: z
					.enum(["utf8", "base64"])
					.optional()
					.describe("'utf8' (default) for text; 'base64' for binary content."),
				verify: z
					.boolean()
					.optional()
					.describe(
						"Check the configuration afterwards and restore the file if it fails. " +
							"Default true for utf8, false for base64 (check_config can't validate binary content)."
					)
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ instance_id, path, content, encoding, verify }) =>
			runTool(ctx.logger, "ha_write_config_file", async () => {
				// See refuseFileWrite for why the caller must name the home.
				const refused = refuseFileWrite(ctx, instance_id, "write");
				if (refused) return refused;
				const fileEncoding: FileEncoding = encoding ?? "utf8";
				const shouldVerify = verify !== undefined ? verify : fileEncoding === "utf8";
				return writeChecked(ctx, path, content, fileEncoding, shouldVerify);
			})
	);

	server.registerTool(
		"ha_upload_file",
		{
			title: "Upload a local file to the config directory",
			description:
				"Copy a file that is already on disk — a web page for www/, an image, a package, a data file — " +
				"into Home Assistant's config directory, without pasting its contents into the call. The MCP " +
				"server reads local_path from its own filesystem, sends it as UTF-8 text when it is text and as " +
				"base64 when it is binary, and writes it exactly as ha_write_config_file does: it replaces any " +
				"file already at 'path', and a YAML file is checked with Home Assistant's configuration check and " +
				"put back if the check fails. At most 2 MiB per file.\n\n" +
				"On the hosted Vome MCP, which runs on Vome's servers and cannot see your files, this tool reads " +
				"nothing: it answers with a one-line curl to run where the file is, to a link that writes this one " +
				"path once, within 5 minutes, and needs no key. A link never writes YAML: there, read the file and " +
				"send its text with ha_write_config_file, which also checks it.\n\n" +
				"Requires the ha:files scope. A successful write does not apply the change: restart Home Assistant " +
				"or reload the relevant domain where that matters. Files under www/ are served at /local/ straight away, " +
				"unless the www folder itself is new since Home Assistant started: then it needs one restart first.",
			inputSchema: {
				instance_id: z
					.string()
					.optional()
					.describe(
						"The instance this upload is for (as listed by vomehome_list_instances). Required when this key " +
							"reaches more than one home; with only one in reach it defaults to that one, and the reply's stamp " +
							"says so. It routes this call to that home (this call only; the session's active instance is " +
							"unchanged), so the upload never lands on whichever home the session happens to be on. An unknown id is refused."
					),
				local_path: z
					.string()
					.min(1)
					.describe(
						"The file on the MCP server's machine: absolute, '~/...', or relative to the server's working directory."
					),
				path: z.string().min(1).describe("Destination relative to the config root, e.g. 'www/floorplan/index.html'."),
				verify: z
					.boolean()
					.optional()
					.describe(
						"Check the configuration afterwards and restore the previous file if it fails. Default true for " +
							"a .yaml/.yml text file, false otherwise (check_config only validates YAML)."
					)
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ instance_id, local_path, path, verify }) =>
			runTool(ctx.logger, "ha_upload_file", async () => {
				const refused = refuseFileWrite(ctx, instance_id, "upload");
				if (refused) return refused;
				// On the hosted server "local" is Vome's disk. Never read it.
				if (ctx.config.hosted) {
					const home = instance_id ?? ctx.instances.activeId();
					if (/\.ya?ml$/i.test(path)) {
						return errorResult(hostedYamlUploadMessage(path, local_path));
					}
					return hostedUploadLink(
						ctx,
						home,
						path,
						local_path,
						hostedUploadMessage(ctx.config.vomehome.apiUrl, home, path, local_path)
					);
				}
				if (!ctx.config.brokered) {
					return errorResult(NEEDS_RELAY);
				}
				const local = await readLocalUpload(local_path);
				if (!local.ok) {
					return errorResult(local.message);
				}
				const shouldVerify = verify ?? (local.encoding === "utf8" && /\.ya?ml$/i.test(path));
				return writeChecked(ctx, path, local.content, local.encoding, shouldVerify, {
					uploaded_from: local.resolved,
					bytes: local.bytes,
					encoding: local.encoding
				});
			})
	);

	server.registerTool(
		"ha_edit_config_file",
		{
			title: "Edit part of a config file in place",
			description:
				"Change part of a text file under the config directory: each edit replaces one exact piece of " +
				"text with another, and must match exactly once. Prefer this to ha_write_config_file for any " +
				"change to an existing file: resending a 70 KB file to change three lines is slow and risks a " +
				"slip anywhere in it. Nothing is written unless every edit applies. Afterwards the " +
				"configuration is checked and the file put back if the edit broke it, as with " +
				"ha_write_config_file. Requires the ha:files scope.",
			inputSchema: {
				instance_id: z
					.string()
					.optional()
					.describe(
						"The instance this edit is for (as listed by vomehome_list_instances). Required when this key " +
							"reaches more than one home; with only one in reach it defaults to that one, and the reply's stamp " +
							"says so. It routes this call to that home (this call only; the session's active instance is " +
							"unchanged), so the edit never lands on whichever home the session happens to be on. An unknown id is refused."
					),
				path: z.string().describe("File relative to the config root, e.g. 'automations.yaml'."),
				edits: z
					.array(
						z.object({
							old_text: z.string().min(1).describe("Text in the file now, exactly, including indentation. Must occur once."),
							new_text: z.string().describe("What it becomes.")
						})
					)
					.min(1)
					.describe("Applied in order, each to the result of the one before."),
				verify: z
					.boolean()
					.optional()
					.describe("Check the configuration afterwards and restore the file if it fails (default true).")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ instance_id, path, edits, verify }) =>
			runTool(ctx.logger, "ha_edit_config_file", async () => {
				const refused = refuseFileWrite(ctx, instance_id, "edit", "Nothing was written.");
				if (refused) return refused;
				const before = await readIfExists(ctx, path, "utf8");
				if (before === null) {
					return errorResult(
						`Nothing written: ${path} does not exist or is not UTF-8 text. Create it with ha_write_config_file.`
					);
				}
				let content = before;
				for (const [index, edit] of edits.entries()) {
					const at = content.indexOf(edit.old_text);
					const again = at < 0 ? -1 : content.indexOf(edit.old_text, at + 1);
					if (at < 0 || again >= 0) {
						return errorResult(
							`Nothing written: edit ${index + 1} of ${edits.length} ${at < 0 ? "matches nothing" : "matches more than once"} ` +
								`in ${path}. Quote more of the surrounding text so it matches exactly once.`
						);
					}
					content = content.slice(0, at) + edit.new_text + content.slice(at + edit.old_text.length);
				}
				if (content === before) {
					return jsonResult({ path, written: false, note: "The edits leave the file unchanged." });
				}
				return writeAndVerify(ctx, path, content, "utf8", before, verify ?? true);
			})
	);

	server.registerTool(
		"ha_delete_config_file",
		{
			title: "Delete a file in Home Assistant's config directory",
			description:
				"Delete one file under the config directory — a throwaway test file, a superseded " +
				"package, something you wrote and no longer need. It deletes a single file only, " +
				"never a directory. The Vome component on the home refuses configuration.yaml, " +
				"secrets.yaml and Home Assistant's database (also through a link with another name), " +
				"anything outside the config directory, and .storage.\n\n" +
				"There is no undo, so read the file first if its contents might be wanted, and ask the " +
				"owner before deleting anything you did not create. If something !includes the file, " +
				"remove that reference first or Home Assistant will fail its configuration check. " +
				"Requires the ha:files scope.",
			inputSchema: {
				instance_id: z
					.string()
					.optional()
					.describe(
						"The instance this delete is for (as listed by vomehome_list_instances). Required when this key " +
							"reaches more than one home; with only one in reach it defaults to that one, and the reply's stamp " +
							"says so. It routes this call to that home (this call only; the session's active instance is " +
							"unchanged), so the delete never lands on whichever home the session happens to be on. An unknown id is refused."
					),
				path: z.string().describe("File relative to the config root, e.g. 'packages/old.yaml'.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ instance_id, path }) =>
			runTool(ctx.logger, "ha_delete_config_file", async () => {
				// Same rule as writes: a delete on the wrong house cannot be undone.
				const refused = refuseFileWrite(ctx, instance_id, "delete", "Nothing was deleted.");
				if (refused) return refused;
				try {
					const result = await filesRequest<Record<string, unknown>>(
						ctx,
						`/delete?path=${encodeURIComponent(path)}`,
						{ method: "POST" }
					);
					return jsonResult(result);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					// A component from before /delete existed refuses it by name.
					if (/non-allowlisted/.test(message)) {
						return errorResult(
							"This home's Vome component predates file deletion. Update the Vome " +
								"add-on (0.3.55 or later) or the integration (0.9.39 or later), then try again."
						);
					}
					throw error;
				}
			})
	);
	server.registerTool(
		"ha_move_config_file",
		{
			title: "Move or rename a config file",
			description:
				"Move or rename one file under Home Assistant's config directory, e.g. a package into " +
				"'packages/', or 'esphome/frontpath/frontpath-rgb.yaml' up a folder. Missing folders on " +
				"the way to 'to' are created. Refuses to replace an existing file unless overwrite is " +
				"true, never moves a folder, and leaves configuration.yaml, secrets.yaml and the database " +
				"where they are. Anything that includes or !include's the old path still points at it: " +
				"update those (ha_edit_config_file), then ha_check_config. Requires the ha:files scope.",
			inputSchema: {
				instance_id: z
					.string()
					.optional()
					.describe(
						"The instance this move is for (as listed by vomehome_list_instances). Required when this key " +
							"reaches more than one home; with only one in reach it defaults to that one, and the reply's stamp " +
							"says so. It routes this call to that home (this call only; the session's active instance is " +
							"unchanged), so the move never lands on whichever home the session happens to be on. An unknown id is refused."
					),
				path: z.string().describe("File to move, relative to the config root."),
				to: z.string().describe("Its new path, relative to the config root."),
				overwrite: z.boolean().optional().describe("Replace a file already at 'to' (default false).")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ instance_id, path, to, overwrite }) =>
			runTool(ctx.logger, "ha_move_config_file", async () => {
				const refused = refuseFileWrite(ctx, instance_id, "move", "Nothing was moved.");
				if (refused) return refused;
				const query =
					`?path=${encodeURIComponent(path)}&to=${encodeURIComponent(to)}` +
					`&overwrite=${overwrite ? 1 : 0}`;
				try {
					return jsonResult(await filesRequest(ctx, `/move${query}`, { method: "POST" }));
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (OLD_RELAY.test(message)) return errorResult(RELAY_BEHIND);
					if (OLD_COMPONENT.test(message)) {
						return errorResult(
							"This home's Vome component predates moving files. Update the Vome add-on " +
								"(0.3.66 or later) or the integration (0.9.51 or later), then try again."
						);
					}
					throw error;
				}
			})
	);

	server.registerTool(
		"ha_list_media_files",
		{
			title: "List media files",
			description:
				"List a folder in Home Assistant's media: camera snapshots saved by camera.snapshot, " +
				"recordings, TTS output, anything under Media → My media. Folders that media_dirs in " +
				"configuration.yaml names (frontpath: /config/frontpath_snapshots, say) are listed at the " +
				"root by that name and reached as '<name>/...', e.g. path='frontpath'. Read-only.\n\n" +
				"'glob' and sort='newest' apply to the whole folder before it is paged, so sort='newest' " +
				"with limit=10 gives the ten latest snapshots however many there are. Requires the " +
				"ha:files scope.",
			inputSchema: {
				path: z
					.string()
					.optional()
					.describe("Folder relative to /media, or a media_dirs name such as 'frontpath'. Omit for the root."),
				...listingArgs()
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ path, glob, sort, offset, limit }) =>
			runTool(ctx.logger, "ha_list_media_files", async () => {
				const options = { glob, sort, offset, limit };
				try {
					const listing = await filesRequest<ComponentListing>(
						ctx,
						`/list${listingQuery(path, options)}`,
						{ method: "GET" },
						"media"
					);
					return jsonResult(shapeHomeListing(listing, path ?? "", options));
				} catch (error) {
					return mediaError(error);
				}
			})
	);

	server.registerTool(
		"ha_read_media_file",
		{
			title: "Read a media file",
			description:
				"Read one file from Home Assistant's media: /media, or a folder media_dirs names, reached " +
				"by that name ('frontpath/<file>' for frontpath: /config/frontpath_snapshots). A JPEG, PNG, GIF or WebP " +
				"comes back as an image you can look at — a snapshot an automation saved with " +
				"camera.snapshot, say. Other files come back as text, or as base64 with encoding='base64'. " +
				"Read-only, and limited to a few megabytes (no video). Requires the ha:files scope.",
			inputSchema: {
				path: z
					.string()
					.describe(
						"File relative to /media, e.g. 'snapshots/front_door.jpg', or under a media_dirs name, " +
							"e.g. 'frontpath/2026-12-07_0800.jpg'. ha_list_media_files with sort='newest' finds the latest."
					),
				encoding: z
					.enum(["utf8", "base64"])
					.optional()
					.describe("For a file that isn't an image: 'utf8' (default) or 'base64'.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ path, encoding }) =>
			runTool(ctx.logger, "ha_read_media_file", async () => {
				const imageType = imageTypeFor(path);
				const fileEncoding: FileEncoding = imageType ? "base64" : encoding ?? "utf8";
				let result: { content?: string; size?: number } | undefined;
				try {
					result = await filesRequest<{ content?: string; size?: number }>(
						ctx,
						`/read?path=${encodeURIComponent(path)}&encoding=${fileEncoding}`,
						{ method: "GET" },
						"media"
					);
				} catch (error) {
					return mediaError(error);
				}
				const content = result?.content ?? "";
				if (imageType) {
					return imageResult(content, imageType, path);
				}
				if (fileEncoding === "base64") {
					return jsonResult({ path, encoding: "base64", content });
				}
				return textResult(content);
			})
	);
}

function mediaError(error: unknown): CallToolResult {
	const message = error instanceof Error ? error.message : String(error);
	if (OLD_RELAY.test(message)) return errorResult(RELAY_BEHIND);
	if (OLD_COMPONENT.test(message)) {
		return errorResult(
			"This home's Vome component predates reading /media. Update the Vome add-on (0.3.66 or " +
				`later) or the integration (0.9.51 or later), then try again. (${message.slice(0, 200)})`
		);
	}
	return errorResult(message);
}
