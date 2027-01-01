/**
 * `home-assistant-mcp serve` — remote (multi-tenant) MCP over Streamable HTTP.
 *
 * Why this exists: the stdio mode requires every user to have Node and a
 * working `npx` on their PATH, which is exactly what breaks on machines using
 * nvm/fnm (an editor spawns the server with a minimal environment, or a login
 * shell resets PATH, and the client sees only "Connection closed"). Hosting the
 * server means a client needs nothing but a URL and a token.
 *
 * Nothing is given up by moving the process to the server: in brokered mode the
 * MCP is a pure translation layer that calls the VomeHome HTTP API, and all the
 * policy — scope checks, the sensitive-domain deny-list, ownership re-checks and
 * audit logging — is already enforced server-side by the portal.
 *
 * Tenancy model: one MCP session === one VomeHome token. The token arrives as a
 * bearer credential on `initialize`, and its {@link ToolContext} (clients,
 * instance registry, active instance) lives only for that session. Sessions are
 * bound to the token that created them, so a leaked session id cannot be driven
 * by a different token.
 */
import * as http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { loadConfig } from "../config.js";
import type { Logger, LogLevel } from "../logger.js";
import { createToolContext } from "../context.js";
import { createVomeHomeClient, VomeHomeError } from "../vomehome/client.js";
import { NO_HOME_YET } from "../vomehome/instances.js";
import { COMPACT_INSTRUCTIONS, registerTools, wantsCompact } from "../tools/compact.js";
import { registerGuidance, serverInstructions } from "../guidance/register.js";
import { MAX_TOOL_INPUT_ELEMENTS, SERVER_NAME, SERVER_VERSION, setClientMode } from "../version.js";
import { ToolUsage, withToolUsage } from "./toolUsage.js";
import {
	createInstanceMemory,
	SESSION_FILE_NAME,
	stateDirectoryFromEnv,
	type RememberedInstance
} from "./instanceMemory.js";
import type { InstanceChoice } from "../tools/helpers.js";

/**
 * A session id this server no longer holds, and cannot revive (see
 * openSession): the client must initialize again.
 */
class ExpiredSessionError extends Error {
	constructor() {
		super("Unknown or expired MCP session. Re-initialize to continue.");
		this.name = "ExpiredSessionError";
	}
}

const DEFAULT_PORT = 3400;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PATH = "/mcp";
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

/** How often the per-tool call counts are logged (see toolUsage.ts). */
const USAGE_INTERVAL_MS = 60 * 60 * 1000;
/** Refuse oversized bodies before parsing; MCP requests are small. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface ServeArgs {
	port: number;
	host: string;
	path: string;
	/** VomeHome portal base URL every session brokers through. */
	apiUrl: string;
	sessionTtlMs: number;
	/**
	 * Where each client's last chosen instance is kept across restarts; null keeps
	 * it in memory only. Defaults to systemd's `$STATE_DIRECTORY`.
	 */
	stateDir: string | null;
	logLevel: LogLevel;
	help: boolean;
}

interface Session {
	transport: StreamableHTTPServerTransport;
	server: McpServer;
	close: () => Promise<void>;
	/** SHA-256 of the bearer token that opened this session (never the token). */
	tokenHash: Buffer;
	/** Key for this session's remembered instance: token hash plus client name. */
	tokenKey: string;
	/** The instance this session is currently targeting. */
	activeId: () => string;
	/** The instance the caller explicitly switched to, or null (see InstanceManager.chosenId). */
	chosenId: () => string | null;
	/** The instance it started on, so an explicit switch can be told from the default. */
	startedOn: string;
	/** The client's name from `initialize`, kept with the session's home so a revival knows it. */
	clientName: string;
	/** Key for this session id's home in the session memory (see openSession). */
	sessionKey: string;
	/** The instance last written under sessionKey. */
	recorded: string;
	lastSeen: number;
}

function parseArgs(argv: string[], config: Config): ServeArgs {
	const args: ServeArgs = {
		port: Number(process.env.MCP_HTTP_PORT ?? DEFAULT_PORT),
		host: process.env.MCP_HTTP_HOST ?? DEFAULT_HOST,
		path: process.env.MCP_HTTP_PATH ?? DEFAULT_PATH,
		apiUrl: config.vomehome.apiUrl,
		sessionTtlMs: DEFAULT_SESSION_TTL_MS,
		stateDir: stateDirectoryFromEnv(),
		logLevel: config.logLevel,
		help: false
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--port") {
			args.port = Number(argv[++i]);
		} else if (arg === "--host") {
			args.host = argv[++i] ?? args.host;
		} else if (arg === "--path") {
			args.path = argv[++i] ?? args.path;
		} else if (arg === "--api-url") {
			args.apiUrl = (argv[++i] ?? args.apiUrl).replace(/\/+$/, "");
		} else if (arg === "--session-ttl") {
			args.sessionTtlMs = Number(argv[++i]) * 1000;
		} else if (arg === "--state-dir") {
			args.stateDir = argv[++i] ?? args.stateDir;
		} else if (arg === "--help" || arg === "-h") {
			args.help = true;
		}
	}
	return args;
}

function line(text = ""): void {
	process.stdout.write(`${text}\n`);
}

function printUsage(): void {
	line("Usage: home-assistant-mcp serve [--port 3400] [--host 127.0.0.1] [--path /mcp]");
	line("                                [--api-url https://vome.io] [--session-ttl 1800]");
	line("                                [--state-dir /var/lib/vomehome-mcp]");
	line("");
	line("Serves MCP over Streamable HTTP so clients need no local Node install.");
	line("Each session authenticates with a VomeHome API token:");
	line("");
	line('  Authorization: Bearer <vomehome-token>');
	line("");
	line("A client can pin the instance its sessions start on with ?instance=<id> on");
	line("the endpoint URL; otherwise each starts on the one it last chose, which");
	line("--state-dir (or systemd's $STATE_DIRECTORY) keeps across restarts. It also");
	line("keeps each session's instance, so a session id a client still holds after a");
	line("restart or an idle timeout is revived there rather than refused.");
	line("");
	line("Intended to sit behind a TLS-terminating reverse proxy, which is why it");
	line("binds to loopback by default. GET /healthz reports liveness.");
}

/**
 * Bearer token from the Authorization header, or "" when absent/malformed.
 * Exported for tests.
 */
export function bearerToken(req: http.IncomingMessage): string {
	const header = req.headers.authorization;
	if (typeof header !== "string") {
		return "";
	}
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match ? (match[1] ?? "").trim() : "";
}

function hashToken(token: string): Buffer {
	return createHash("sha256").update(token).digest();
}

/** Constant-time compare so session binding cannot be probed by timing. */
function sameToken(a: Buffer, b: Buffer): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}

/**
 * JSON-RPC-shaped error, as MCP clients expect even for transport-level
 * failures — a bare HTTP status tends to surface as an unhelpful
 * "Connection closed" in the client UI.
 */
function sendRpcError(
	res: http.ServerResponse,
	status: number,
	code: number,
	message: string,
	challenge = 'Bearer realm="VomeHome", error="invalid_token"'
): void {
	if (status === 401) {
		res.setHeader("WWW-Authenticate", challenge);
	}
	sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

/** How often the server asks the portal whether browser sign-in is on. */
const SIGN_IN_CHECK_MS = 60 * 1000;

/**
 * Where a client can read how to sign in to this endpoint in the browser
 * (RFC 9728 protected resource metadata), or null when the portal does not
 * offer sign-in.
 *
 * The portal is the authorisation server and owns the switch (its
 * `mcp_oauth` gate), and this process only knows the portal by a loopback
 * address. So it asks the portal for the document and takes the public
 * address from the `resource` the portal names in it, rather than being
 * configured with a second copy of either. Exported for tests.
 */
export async function signInMetadataUrl(apiUrl: string, path: string): Promise<string | null> {
	const wellKnown = `/.well-known/oauth-protected-resource${path}`;
	try {
		const response = await fetch(`${apiUrl}${wellKnown}`, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(5000)
		});
		if (!response.ok) {
			return null;
		}
		const body = (await response.json()) as { resource?: unknown };
		if (typeof body.resource !== "string") {
			return null;
		}
		const resource = new URL(body.resource);
		if (resource.protocol !== "https:" && resource.protocol !== "http:") {
			return null;
		}
		return `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname.replace(/\/+$/, "")}`;
	} catch {
		return null;
	}
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("Request body too large."));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (raw.length === 0) {
				resolve(undefined);
				return;
			}
			try {
				resolve(JSON.parse(raw));
			} catch (error) {
				reject(new Error(`Invalid JSON body: ${(error as Error).message}`));
			}
		});
		req.on("error", reject);
	});
}

/**
 * Puts a fresh transport into the state an initialize would have left it in,
 * under an existing session id. The SDK has no public way to do this, so it
 * sets the web-standard transport's own fields, and says false if they are not
 * where this SDK version keeps them; serve.test.ts revives a session for real,
 * so an SDK change that moves them fails the build rather than the client.
 */
function markInitialized(transport: StreamableHTTPServerTransport, sessionId: string): boolean {
	const inner = (transport as unknown as { _webStandardTransport?: Record<string, unknown> })._webStandardTransport;
	if (!inner || inner._initialized !== false) {
		return false;
	}
	inner.sessionId = sessionId;
	inner._initialized = true;
	return true;
}

/** A listening MCP HTTP server, so callers (and tests) can shut it down. */
export interface RunningMcpServer {
	/** Actual bound port — resolves an ephemeral `port: 0` to a real number. */
	readonly port: number;
	/** Live session count, as reported by /healthz. */
	sessionCount(): number;
	close(): Promise<void>;
}

/**
 * Starts the HTTP server and returns once it is listening.
 *
 * Exported separately from {@link runServe} so tests can drive the real request
 * path against an ephemeral port without the process-level signal handling.
 */
export async function startMcpHttpServer(args: ServeArgs, logger: Logger): Promise<RunningMcpServer> {
	setClientMode("hosted");
	const usage = new ToolUsage();
	const sessions = new Map<string, Session>();

	/**
	 * The portal's sign-in document address while it offers browser sign-in,
	 * else null. Re-read on a timer, so opening or shutting the portal's gate
	 * takes effect here within a minute with no restart.
	 */
	let signIn: string | null = await signInMetadataUrl(args.apiUrl, args.path);
	/**
	 * The WWW-Authenticate value for a 401. With sign-in on it names the
	 * document a client starts from; a token that was sent and refused is
	 * also marked invalid, so the client signs in afresh rather than
	 * retrying it. With sign-in off it is what this server always sent.
	 */
	const challenge = (tokenSent: boolean): string | undefined => {
		if (!signIn) {
			return undefined;
		}
		const invalid = tokenSent ? ', error="invalid_token"' : "";
		return `Bearer realm="VomeHome"${invalid}, resource_metadata="${signIn}"`;
	};

	/**
	 * Session environment, shaped exactly like the stdio one so both transports
	 * go through the same `loadConfig` rules. The token is the only per-tenant
	 * input; write/config flags are deliberately left unset, which in brokered
	 * mode means "defer to the API key's server-side scopes".
	 */
	function sessionEnv(token: string, instanceId: string, instanceIds: string[]): NodeJS.ProcessEnv {
		return {
			VOMEHOME_TOKEN: token,
			VOMEHOME_API_URL: args.apiUrl,
			VOMEHOME_INSTANCE_ID: instanceId,
			VOMEHOME_INSTANCES: instanceIds.length > 0 ? JSON.stringify(instanceIds) : "",
			LOG_LEVEL: args.logLevel,
			// The process's disk is this server's, not the caller's machine.
			MCP_HOSTED: "1"
		} as NodeJS.ProcessEnv;
	}

	/**
	 * Builds the per-session context, discovering the token's instances first.
	 *
	 * The discovery call is load-bearing rather than a convenience: brokered mode
	 * only engages when at least one instance is known (see `loadConfig`), and a
	 * hosted server has no `VOMEHOME_INSTANCE_ID` to fall back on. Asking the
	 * portal what this token can reach both turns brokering on and lets the first
	 * `ha_*` call work without the client having to call `vomehome_use_instance`.
	 */
	/**
	 * Last instance each token selected with `vomehome_use_instance`, keyed by
	 * token hash and client name, and outliving the session that chose it. A
	 * switch never moves another session that is already open; it is what the
	 * *next* session with that token and client name starts on (contextForToken).
	 * Two windows of the same client therefore share it: one that reconnects
	 * starts where the other last switched to. A `?instance=` pin in the client's
	 * URL overrides it, and the tools' `instance_id` refuses a call that would
	 * land on the other home.
	 *
	 * Sessions are not permanent: an idle one is reaped, a transport can
	 * reconnect, and the service can restart. Each of those builds a fresh
	 * context, which used to silently reset the active instance back to the
	 * first one the token could see — so an agent mid-conversation would
	 * carry on querying a *different* Home Assistant and quietly get answers
	 * about the wrong house. The stdio server never had this failure mode
	 * because it was one long-lived process per client.
	 */
	const lastActiveByToken = createInstanceMemory(args.stateDir, logger);

	/**
	 * Which home each session id was last on, kept past the session so an
	 * expired one can be revived there (openSession). A file of its own: a
	 * busy day opens many sessions, and sharing the other memory's entry cap
	 * would let them push clients' chosen instances out.
	 */
	const lastActiveBySession = createInstanceMemory(args.stateDir, logger, Date.now, SESSION_FILE_NAME);

	/**
	 * Key for one session id's home. Bound to the token hash, so a session id
	 * on its own revives nothing.
	 */
	function sessionKeyFor(token: string, sessionId: string): string {
		return `${hashToken(token).toString("hex")}:${sessionId}`;
	}

	/**
	 * Key for the remembered instance: the token *and* which client asked.
	 *
	 * Keying on the token alone made the memory shared between every client
	 * holding it, so an agent in one editor could silently retarget an agent in
	 * another at a different house — neither of them told. Including the
	 * client's own name from `initialize` keeps a reconnect resuming its own
	 * choice while leaving other clients on theirs. Two windows of the *same*
	 * client still share, which is the narrow case and arguably what you want.
	 */
	function memoryKeyFor(token: string, clientName: string): string {
		return `${hashToken(token).toString("hex")}:${clientName}`;
	}

	/** The client's self-reported name from `initialize`, or a safe placeholder. */
	function clientNameFrom(body: unknown): string {
		const info = (body as { params?: { clientInfo?: { name?: unknown } } })?.params?.clientInfo;
		const name = typeof info?.name === "string" ? info.name.trim() : "";
		return name ? name.slice(0, 64) : "unknown-client";
	}

	async function contextForToken(
		token: string,
		memoryKey: string,
		clientName: string,
		pinned: string | null,
		revivedOn: string | null = null
	): Promise<ReturnType<typeof createToolContext>> {
		// Bootstrap config: the VomeHome client needs only a token and a URL, so
		// it can be built before any instance is known.
		const bootstrap = loadConfig(sessionEnv(token, "", []));
		const ids = (await createVomeHomeClient(bootstrap, logger).listInstances())
			.map((instance) => instance.id)
			.filter((id) => id.length > 0);
		// No home yet is a session, not a refusal. It was a 403 ("this token
		// cannot reach any Home Assistant instance"), which turned away exactly
		// the person the sign-in is for: a new account, whose first request is
		// to create a home. The session has the account tools; every Home
		// Assistant tool says how to get a home (instanceStamp.ts). A session
		// revived from a home that is gone still stays expired.
		if (ids.length === 0) {
			if (revivedOn) {
				throw new ExpiredSessionError();
			}
			logger.info(`${clientName} opened a session with no home yet`);
			return createToolContext(loadConfig(sessionEnv(token, "", [])), logger);
		}
		// A revived session goes back to the home it was on and only there: if
		// the token can no longer reach it, the session stays expired rather
		// than carrying on in another house. One revived from having no home
		// (recorded as "") starts like a new session.
		if (revivedOn) {
			if (!ids.includes(revivedOn)) {
				throw new ExpiredSessionError();
			}
			return createToolContext(loadConfig(sessionEnv(token, revivedOn, ids)), logger, {
				instanceChoice: { source: "remembered" }
			});
		}
		// Resume the token's last explicit choice, so a reconnect does not
		// silently retarget a conversation at a different house. Only honoured
		// while the instance is still reachable by this token — a revoked grant
		// must not be resurrected from memory.
		// A pin in the client's own config (`?instance=` on the endpoint URL) comes first: it is
		// the person saying which house this setup is for, so each project can have its own.
		// It is held to the same rule as memory: only an instance this token can still reach.
		const remembered = lastActiveByToken.get(memoryKey);
		if (pinned && !ids.includes(pinned)) {
			logger.warn(`${clientName} pins instance ${pinned}, which this token cannot reach; ignoring the pin`);
		}
		// Whether the instance is online is checked on the first tool call, not
		// here (instanceCheck.ts): it needs the portal's slower live probe, and
		// a session should open fast. `source` tells that check whether the
		// start was somebody's choice (kept, with a warning) or just the first
		// on the list (swapped for an online one, and said so).
		const choice: InstanceChoice =
			pinned && ids.includes(pinned)
				? { source: "pinned" }
				: remembered && ids.includes(remembered.instanceId)
					? { source: "remembered" }
					: { source: "default" };
		const active =
			choice.source === "pinned"
				? (pinned as string)
				: choice.source === "remembered"
					? (remembered as RememberedInstance).instanceId
					: (ids[0] as string);
		if (choice.source === "remembered" && ids[0] !== active) {
			logger.debug(`Restored active instance ${active} for a reconnecting ${clientName}`);
		}
		return createToolContext(loadConfig(sessionEnv(token, active, ids)), logger, { instanceChoice: choice });
	}

	async function dropSession(sessionId: string): Promise<void> {
		const session = sessions.get(sessionId);
		if (!session) {
			return;
		}
		sessions.delete(sessionId);
		await session.close();
		logger.debug(`MCP session ${sessionId} closed (${sessions.size} open)`);
	}

	/**
	 * Opens a session: a new one for an initialize request, or, with
	 * `revive`, the session id a client is still using after the server
	 * forgot it.
	 *
	 * A session ended mid-task when it sat idle past the reaping window or the
	 * server restarted for a deploy, and the client was told "Unknown or
	 * expired MCP session"; several clients do not re-initialize on that, so
	 * the agent lost every Vome tool until the user restarted it (GamlaBio,
	 * Oct 2026). A revived session keeps its id and goes back to the home it
	 * was last on (contextForToken).
	 */
	async function openSession(
		token: string,
		body: unknown,
		req: http.IncomingMessage,
		res: http.ServerResponse,
		revive?: { sessionId: string; instanceId: string; clientName: string }
	): Promise<void> {
		const clientName = revive ? revive.clientName : clientNameFrom(body);
		const memoryKey = memoryKeyFor(token, clientName);
		const params = new URL(req.url ?? "/", "http://localhost").searchParams;
		const pinned = revive ? null : params.get("instance")?.trim() || null;
		// Read on a revived session too: the client still has the list it was
		// given, and every request it sends carries the same URL.
		const compact = wantsCompact(params.get("tools"));
		const ctx = await contextForToken(token, memoryKey, clientName, pinned, revive?.instanceId ?? null);
		// For the instructions below. Before the check on a session revived
		// meanwhile, so nothing is awaited between that check and registering.
		await ctx.rules?.load();

		// Two requests on one expired id can both get here; the first to finish
		// revives it and the other joins that session.
		const revivedMeanwhile = revive ? sessions.get(revive.sessionId) : undefined;
		if (revivedMeanwhile) {
			await ctx.ws.close().catch(() => undefined);
			revivedMeanwhile.lastSeen = Date.now();
			await revivedMeanwhile.transport.handleRequest(req, res, body);
			return;
		}

		// A client shows its model the instructions when the session opens, so a
		// session with no home says so before the first Home Assistant call fails,
		// and every session hears the owner's rules and about the guides.
		const server = new McpServer(
			{ name: SERVER_NAME, version: SERVER_VERSION },
			{
				instructions: serverInstructions({
					noHomeYet: ctx.instances.sessionActiveId() === "" ? NO_HOME_YET : undefined,
					ownerRules: ctx.rules?.text(),
					compact: compact ? COMPACT_INSTRUCTIONS : undefined
				}),
				maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS
			}
		);
		registerTools(server, ctx, { compact, count: (s) => withToolUsage(s, usage) });
		registerGuidance(server);

		const remember = (sessionId: string): void => {
			const sessionKey = sessionKeyFor(token, sessionId);
			const active = ctx.instances.sessionActiveId();
			sessions.set(sessionId, {
				transport,
				server,
				close: async () => {
					await ctx.ws.close().catch(() => undefined);
					await server.close().catch(() => undefined);
				},
				tokenHash: hashToken(token),
				tokenKey: memoryKey,
				activeId: () => ctx.instances.sessionActiveId(),
				chosenId: () => ctx.instances.chosenId(),
				startedOn: active,
				clientName,
				sessionKey,
				recorded: active,
				lastSeen: Date.now()
			});
			lastActiveBySession.set(sessionKey, active, clientName);
			logger.info(`MCP session ${sessionId} ${revive ? "revived" : "opened"} (${sessions.size} open)`);
		};

		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: remember,
			onsessionclosed: (sessionId) => {
				// Ended by the client, not lost: nothing to revive.
				lastActiveBySession.delete(sessionKeyFor(token, sessionId));
				void dropSession(sessionId);
			}
		});
		transport.onclose = () => {
			const id = transport.sessionId;
			if (id) {
				void dropSession(id);
			}
		};

		await server.connect(transport);
		if (revive) {
			if (!markInitialized(transport, revive.sessionId)) {
				await server.close().catch(() => undefined);
				await ctx.ws.close().catch(() => undefined);
				throw new ExpiredSessionError();
			}
			remember(revive.sessionId);
		}
		await transport.handleRequest(req, res, body);
	}

	const httpServer = http.createServer((req, res) => {
		void (async () => {
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

			if (url.pathname === "/healthz") {
				sendJson(res, 200, {
					ok: true,
					server: SERVER_NAME,
					version: SERVER_VERSION,
					sessions: sessions.size
				});
				return;
			}

			if (url.pathname !== args.path) {
				sendRpcError(res, 404, -32601, `No MCP endpoint at ${url.pathname}. Use ${args.path}.`);
				return;
			}

			const token = bearerToken(req);
			if (!token) {
				sendRpcError(
					res,
					401,
					-32001,
					signIn
						? "Missing bearer token. Sign in: your MCP client can open Vome's sign-in page in the browser (in Claude Code, run /mcp). Or send 'Authorization: Bearer <vomehome-token>' with a key from the VomeHome portal under Account -> API tokens."
						: "Missing bearer token. Send 'Authorization: Bearer <vomehome-token>' — mint one in the VomeHome portal under Account -> API tokens.",
					challenge(false)
				);
				return;
			}

			const sessionId = req.headers["mcp-session-id"];
			const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

			if (existing) {
				// Bind the session to its originating token: possessing a session id
				// must never be enough to act as somebody else.
				if (!sameToken(existing.tokenHash, hashToken(token))) {
					sendRpcError(res, 403, -32002, "This MCP session belongs to a different token.");
					return;
				}
				existing.lastSeen = Date.now();
				await existing.transport.handleRequest(req, res, req.method === "POST" ? await readBody(req) : undefined);
				// Remember the instance only when this session has actually moved
				// off the one it started on. Recording it unconditionally meant
				// every request rewrote the memory, so two clients sharing a
				// token overwrote each other continuously and a third inherited
				// whichever wrote last. Reading it back after the request is
				// still how a vomehome_use_instance is noticed, without the
				// transport needing to know that tool exists. Only an explicit
				// switch counts: when the session moved itself off an offline
				// default (instanceCheck.ts), nobody chose where it landed, so
				// that must not become the next session's start.
				const now = existing.chosenId();
				if (now !== null && now !== existing.startedOn) {
					lastActiveByToken.set(existing.tokenKey, now);
				}
				// The session's own home, however it got there (a switch, or a
				// move off an offline default), is where a revival puts it back.
				const on = existing.activeId();
				if (on !== existing.recorded) {
					existing.recorded = on;
					lastActiveBySession.set(existing.sessionKey, on, existing.clientName);
				}
				return;
			}

			if (typeof sessionId === "string" && sessionId.length > 0) {
				// A session this server forgot (reaped, or lost to a restart), still
				// held by its client: revive it where it was. Only on a POST that is
				// not an initialize; anything else is told to re-initialize.
				const known = req.method === "POST" ? lastActiveBySession.get(sessionKeyFor(token, sessionId)) : undefined;
				if (known) {
					const body = await readBody(req);
					if (!isInitializeRequest(body)) {
						await openSession(token, body, req, res, {
							sessionId,
							instanceId: known.instanceId,
							clientName: known.client ?? "unknown-client"
						});
						return;
					}
				}
				throw new ExpiredSessionError();
			}

			if (req.method !== "POST") {
				sendRpcError(res, 405, -32000, "Open a session with an initialize request first.");
				return;
			}

			const body = await readBody(req);
			if (!isInitializeRequest(body)) {
				sendRpcError(res, 400, -32000, "Expected an initialize request to open a new MCP session.");
				return;
			}

			await openSession(token, body, req, res);
		})().catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			logger.warn(`Request failed: ${message}`);
			if (res.headersSent) {
				res.end();
				return;
			}
			// Distinguish "your token is wrong" from "we broke", so the client shows
			// something actionable instead of a bare connection failure.
			if (error instanceof ExpiredSessionError) {
				sendRpcError(res, 404, -32001, message);
			} else if (error instanceof VomeHomeError && (error.status === 401 || error.status === 403)) {
				sendRpcError(
					res,
					401,
					-32001,
					signIn
						? `VomeHome rejected this token (status ${error.status}). Sign in again from your MCP client, or mint a new key in the portal under Account -> API tokens.`
						: `VomeHome rejected this token (status ${error.status}). Mint a new one in the portal under Account -> API tokens.`,
					challenge(true)
				);
			} else if (error instanceof VomeHomeError) {
				sendRpcError(res, 502, -32603, `VomeHome portal error: ${message}`);
			} else {
				sendRpcError(res, 500, -32603, `Internal error: ${message}`);
			}
		});
	});

	// Idle sessions hold a WebSocket to Home Assistant open, so reap them rather
	// than waiting for a client that may never send DELETE.
	const sweep = setInterval(() => {
		const cutoff = Date.now() - args.sessionTtlMs;
		for (const [id, session] of sessions) {
			if (session.lastSeen < cutoff) {
				logger.info(`MCP session ${id} expired after inactivity`);
				void dropSession(id);
			}
		}
	}, SWEEP_INTERVAL_MS);
	sweep.unref();

	const signInTimer = setInterval(() => {
		void signInMetadataUrl(args.apiUrl, args.path).then((found) => {
			if (found !== signIn) {
				logger.info(found ? `Browser sign-in is on (${found})` : "Browser sign-in is off");
				signIn = found;
			}
		});
	}, SIGN_IN_CHECK_MS);
	signInTimer.unref();

	const logUsage = (): void => {
		const line = usage.flush();
		if (line) logger.info(line);
	};
	const usageTimer = setInterval(logUsage, USAGE_INTERVAL_MS);
	usageTimer.unref();

	await new Promise<void>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(args.port, args.host, resolve);
	});
	const address = httpServer.address();
	const boundPort = typeof address === "object" && address !== null ? address.port : args.port;
	logger.info(
		`${SERVER_NAME} v${SERVER_VERSION} serving MCP over HTTP on http://${args.host}:${boundPort}${args.path} (brokering via ${args.apiUrl})`
	);

	return {
		port: boundPort,
		sessionCount: () => sessions.size,
		close: async () => {
			clearInterval(sweep);
			clearInterval(usageTimer);
			clearInterval(signInTimer);
			// A restart (every deploy) would otherwise lose the window so far.
			logUsage();
			await Promise.all([...sessions.keys()].map((id) => dropSession(id)));
			await new Promise<void>((resolve) => {
				httpServer.close(() => resolve());
				// Node 18 (still supported) leaves idle keep-alive sockets open on close(), so it
				// waited out their 5 s timeout: every restart, and every test on the CI box.
				httpServer.closeAllConnections();
			});
		}
	};
}

export async function runServe(argv: string[], config: Config, logger: Logger): Promise<number> {
	const args = parseArgs(argv, config);
	if (args.help) {
		printUsage();
		return 0;
	}
	if (!Number.isFinite(args.port) || args.port <= 0) {
		logger.error("--port must be a positive number.");
		return 1;
	}
	if (!/^https?:\/\//i.test(args.apiUrl)) {
		logger.error(
			`--api-url must start with http:// or https:// (got '${args.apiUrl}'). Set VOMEHOME_API_URL or pass --api-url.`
		);
		return 1;
	}

	const server = await startMcpHttpServer(args, logger);
	await new Promise<void>((resolve) => {
		const shutdown = (signal: string): void => {
			logger.info(`Received ${signal}, shutting down`);
			void server.close().finally(resolve);
		};
		process.on("SIGINT", () => shutdown("SIGINT"));
		process.on("SIGTERM", () => shutdown("SIGTERM"));
	});
	return 0;
}
