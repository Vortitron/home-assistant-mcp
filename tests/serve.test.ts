import * as http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bearerToken, signInMetadataUrl, startMcpHttpServer } from "../src/cli/serve.js";
import type { RunningMcpServer, ServeArgs } from "../src/cli/serve.js";
import type { Logger } from "../src/logger.js";

const silentLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
};

const GOOD_TOKEN = "vh_good_token";
/** Flipped by a test to simulate a grant being revoked between sessions. */
let revokeSecondInstance = false;
/** Instances whose relay the fake portal reports as not connected. */
const offlineInstances = new Set<string>();
const NO_INSTANCE_TOKEN = "vh_scopeless_token";
/** Set once the key with no homes has created one on the fake portal. */
let newAccountHasHome = false;
/** Every config-file request the fake portal saw. */
const filesRequests: string[] = [];
/**
 * What the fake portal answers for its sign-in document: undefined is a portal
 * with browser sign-in off (404), anything else is sent as the JSON body.
 */
let signInDocument: unknown;

interface FakePortal {
	url: string;
	close: () => Promise<void>;
}

/** What the fake portal answers for the key's rules; undefined is a portal without the route. */
let ownerRules: { account: string; key: string; key_name: string } | undefined;

/**
 * Stands in for the VomeHome portal: just enough of `/api/v1/instances` for a
 * session to discover what its token can reach, plus one brokered HA endpoint,
 * so tests exercise the real request path rather than a mocked client.
 */
async function makeFakePortal(): Promise<FakePortal> {
	const server = http.createServer((req, res) => {
		const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
		const json = (status: number, body: unknown): void => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (req.url?.includes("/ha/files/")) {
			filesRequests.push(req.url);
		}
		// Public, like the real one: read before any token exists.
		if (req.url === "/.well-known/oauth-protected-resource/mcp") {
			if (signInDocument === undefined) {
				json(404, { error: "not_found" });
			} else {
				json(200, signInDocument);
			}
			return;
		}
		if (token !== GOOD_TOKEN && token !== NO_INSTANCE_TOKEN) {
			json(401, { error: "bad token" });
			return;
		}
		if (req.url === "/api/v1/rules") {
			if (ownerRules === undefined) json(404, { error: "not_found" });
			else json(200, ownerRules);
			return;
		}
		if (req.url?.includes("/ha/files/upload-link") && req.method === "POST") {
			json(200, { url: "https://vome.test/up/file/f1.inst-one.sig", expires_at: Math.floor(Date.now() / 1000) + 900, max_bytes: 2097152 });
			return;
		}
		if (req.url === "/api/v1/instances" || req.url === "/api/v1/instances?live=1") {
			if (req.method === "POST" && token === NO_INSTANCE_TOKEN) {
				newAccountHasHome = true;
				json(201, {
					instance: {
						id: "inst-new",
						name: "Test home",
						status: "starting",
						kind: "hosted",
						granted_scopes: ["ha:read", "ha:write", "ha:config", "ha:files"]
					}
				});
				return;
			}
			const rows =
				token === NO_INSTANCE_TOKEN
					? newAccountHasHome
						? [{ id: "inst-new", name: "Test home", status: "running", kind: "hosted" }]
						: []
					: revokeSecondInstance
						? [{ id: "inst-one", name: "Home", status: "running", kind: "relay" }]
						: [
								{ id: "inst-one", name: "Home", status: "running", kind: "relay" },
								{ id: "inst-two", name: "Cottage", status: "running", kind: "relay" }
							];
			// ?live=1 adds the portal's probe, as relay_live() reports it.
			const live = req.url.endsWith("?live=1");
			json(200, {
				instances: rows.map((row) =>
					live ? { ...row, live: { reachable: !offlineInstances.has(row.id), ha_state: null, ha_health: null } } : row
				)
			});
			return;
		}
		// A short ESPHome build: started, then two polls of output.
		if (req.url === "/api/v1/instances/inst-one/esphome/stream" && req.method === "POST") {
			json(200, { job_id: "job-1" });
			return;
		}
		if (req.url?.startsWith("/api/v1/instances/inst-one/esphome/stream/job-1?cursor=")) {
			const first = req.url.endsWith("cursor=0");
			json(200, first
				? { lines: ["INFO Reading configuration\n", "[1/2] Building C object\n"], cursor: 2, done: false }
				: { lines: ["[2/2] Linking CXX executable\n"], cursor: 3, done: true, exit_code: 0 });
			return;
		}
		if (req.url === "/api/v1/instances/inst-one/ha/config") {
			json(200, { version: "2026.8.0", location_name: "Test Home" });
			return;
		}
		if (req.url === "/api/v1/instances/inst-new" && req.method === "DELETE" && token === NO_INSTANCE_TOKEN) {
			newAccountHasHome = false;
			json(200, { success: true, deleted: "inst-new", name: "Test home" });
			return;
		}
		if (req.url === "/api/v1/instances/inst-new/ha/config") {
			json(200, { version: "2026.12.0", location_name: "Test home" });
			return;
		}
		if (req.url === "/api/v1/instances/inst-two/ha/config") {
			json(200, { version: "2026.8.0", location_name: "Test Cottage" });
			return;
		}
		json(404, { error: `no route ${req.url}` });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections(); // Node 18 would otherwise wait out idle keep-alives
			})
	};
}

function serveArgs(apiUrl: string): ServeArgs {
	return {
		port: 0,
		host: "127.0.0.1",
		path: "/mcp",
		apiUrl,
		sessionTtlMs: 60_000,
		stateDir: null,
		logLevel: "error",
		help: false
	};
}

/** Raw POST to the MCP endpoint, bypassing the SDK client so error paths show. */
async function post(
	url: string,
	body: unknown,
	headers: Record<string, string>
): Promise<{ status: number; body: string; challenge: string | null }> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...headers
		},
		body: JSON.stringify(body)
	});
	return {
		status: response.status,
		body: await response.text(),
		challenge: response.headers.get("www-authenticate")
	};
}

const initBody = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "test", version: "1.0.0" }
	}
};

describe("bearerToken", () => {
	const req = (authorization?: string): http.IncomingMessage =>
		({ headers: authorization === undefined ? {} : { authorization } }) as http.IncomingMessage;

	it("reads a well-formed header", () => {
		expect(bearerToken(req("Bearer abc123"))).toBe("abc123");
	});

	it("is case-insensitive on the scheme and trims padding", () => {
		expect(bearerToken(req("  bearer   abc123  "))).toBe("abc123");
	});

	it("returns empty for a missing or non-bearer header", () => {
		expect(bearerToken(req())).toBe("");
		expect(bearerToken(req("Basic abc123"))).toBe("");
		expect(bearerToken(req("Bearer"))).toBe("");
	});
});

describe("signInMetadataUrl", () => {
	let portal: FakePortal;

	beforeEach(async () => {
		signInDocument = undefined;
		portal = await makeFakePortal();
	});

	afterEach(async () => {
		await portal.close();
	});

	it("is the document's public address, built from the resource the portal names", async () => {
		signInDocument = { resource: "https://staging.vome.test/mcp/" };
		await expect(signInMetadataUrl(portal.url, "/mcp")).resolves.toBe(
			"https://staging.vome.test/.well-known/oauth-protected-resource/mcp"
		);
	});

	it("is null when the portal has sign-in off, answers nonsense or cannot be reached", async () => {
		await expect(signInMetadataUrl(portal.url, "/mcp")).resolves.toBeNull();
		for (const body of [{}, { resource: 7 }, { resource: "not a url" }, { resource: "javascript:alert(1)" }, "text"]) {
			signInDocument = body;
			await expect(signInMetadataUrl(portal.url, "/mcp")).resolves.toBeNull();
		}
		await expect(signInMetadataUrl("http://127.0.0.1:1", "/mcp")).resolves.toBeNull();
	});
});

describe("MCP HTTP server", () => {
	let portal: FakePortal;
	let server: RunningMcpServer;
	let endpoint: string;

	beforeEach(async () => {
		revokeSecondInstance = false;
		signInDocument = undefined;
		offlineInstances.clear();
		portal = await makeFakePortal();
		server = await startMcpHttpServer(serveArgs(portal.url), silentLogger);
		endpoint = `http://127.0.0.1:${server.port}/mcp`;
	});

	afterEach(async () => {
		await server.close();
		await portal.close();
	});

	const connectTo = async (url: string): Promise<Client> => {
		const client = new Client({ name: "test", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(url), {
				requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
			})
		);
		return client;
	};
	const activeOf = async (client: Client): Promise<string> => {
		const result = await client.callTool({ name: "vomehome_list_instances", arguments: {} });
		return JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}").active_instance;
	};

	it("serves a health check without a token", async () => {
		const response = await fetch(`http://127.0.0.1:${server.port}/healthz`);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toMatchObject({ ok: true, sessions: 0 });
	});

	it("rejects a request with no bearer token", async () => {
		const { status, body } = await post(endpoint, initBody, {});
		expect(status).toBe(401);
		expect(body).toContain("Missing bearer token");
	});

	it("reports a token the portal rejects, rather than dropping the connection", async () => {
		const { status, body } = await post(endpoint, initBody, { Authorization: "Bearer nope" });
		expect(status).toBe(401);
		expect(body).toContain("VomeHome rejected this token");
	});

	it("asks for a key, as it always did, while the portal offers no browser sign-in", async () => {
		const missing = await post(endpoint, initBody, {});
		expect(missing.challenge).toBe('Bearer realm="VomeHome", error="invalid_token"');
		expect(missing.body).not.toContain("Sign in");
		const refused = await post(endpoint, initBody, { Authorization: "Bearer nope" });
		expect(refused.challenge).toBe('Bearer realm="VomeHome", error="invalid_token"');
	});

	describe("when the portal offers browser sign-in", () => {
		const document = "https://vome.test/.well-known/oauth-protected-resource/mcp";

		beforeEach(async () => {
			// The server reads the portal's answer as it starts.
			await server.close();
			signInDocument = { resource: "https://vome.test/mcp", authorization_servers: ["https://vome.test"] };
			server = await startMcpHttpServer(serveArgs(portal.url), silentLogger);
			endpoint = `http://127.0.0.1:${server.port}/mcp`;
		});

		it("points a client with no token at the public sign-in document, not at its own loopback portal", async () => {
			const { status, body, challenge } = await post(endpoint, initBody, {});
			expect(status).toBe(401);
			expect(challenge).toBe(`Bearer realm="VomeHome", resource_metadata="${document}"`);
			expect(challenge).not.toContain("127.0.0.1");
			expect(body).toContain("Missing bearer token");
			expect(body).toContain("Sign in");
		});

		it("marks a refused token invalid, so the client signs in again instead of retrying it", async () => {
			const { status, challenge } = await post(endpoint, initBody, { Authorization: "Bearer nope" });
			expect(status).toBe(401);
			expect(challenge).toBe(`Bearer realm="VomeHome", error="invalid_token", resource_metadata="${document}"`);
		});

		it("still serves a client that sends a key", async () => {
			const client = await connectTo(endpoint);
			expect((await client.listTools()).tools.length).toBeGreaterThan(0);
			await client.close();
		});
	});

	describe("a key on an account with no home yet", () => {
		// Staging, 16 Dec 2026: a new sign-in got its key and the hosted server
		// answered 403 "cannot reach any Home Assistant instance", so the one
		// thing a new account comes to do, create a home, could not be asked for.
		const connectNew = async (): Promise<Client> => {
			const client = new Client({ name: "test", version: "1.0.0" });
			await client.connect(
				new StreamableHTTPClientTransport(new URL(endpoint), {
					requestInit: { headers: { Authorization: `Bearer ${NO_INSTANCE_TOKEN}` } }
				})
			);
			return client;
		};
		const textOf = (result: unknown): string =>
			((result as { content?: { text?: string }[] }).content ?? []).map((part) => part.text ?? "").join("\n");

		beforeEach(() => {
			newAccountHasHome = false;
		});

		it("opens a session and says up front how to get a home", async () => {
			const client = await connectNew();
			expect(client.getInstructions()).toContain("vomehome_create_instance");
			const result = await client.callTool({ name: "vomehome_list_instances", arguments: {} });
			// The list alone: no stamp naming a home that does not exist.
			expect((result as { content: unknown[] }).content).toHaveLength(1);
			const listed = JSON.parse(textOf(result));
			expect(listed.instances).toEqual([]);
			await client.close();
		});

		it("answers a huge list of bad values briefly, not with an error per value", async () => {
			// zod keeps an issue for every bad item (GHSA-mrhx-c7xc-m3w5), so one
			// request inside the body limit could use up the process's memory.
			const client = await connectNew();
			const outcome = await client
				.callTool({ name: "ha_get_state", arguments: { entity_ids: Array(200_000).fill(0) } })
				.then((result) => ({ refused: result.isError === true, text: textOf(result) }))
				.catch((error: Error) => ({ refused: true, text: error.message }));
			expect(outcome.refused).toBe(true);
			expect(outcome.text).toContain("more than the maximum of 100000 elements");
			expect(outcome.text.length).toBeLessThan(1_000);
			await client.close();
		});

		it("still hands out the guides, which need no home", async () => {
			const client = await connectNew();
			expect(client.getInstructions()).toContain("ha_get_guide");
			const guide = await client.callTool({ name: "ha_get_guide", arguments: { name: "vome-access" } });
			expect(guide.isError).toBeFalsy();
			expect(textOf(guide)).toContain("Also allow sensitive devices");
			const { resources } = await client.listResources();
			expect(resources.map((r) => r.uri)).toContain("skill://vome-access/SKILL.md");
			const { prompts } = await client.listPrompts();
			expect(prompts.map((p) => p.name)).toContain("build-automation");
			await client.close();
		});

		it("answers every Home Assistant tool with the way to get one, not a broken request", async () => {
			const client = await connectNew();
			for (const name of ["ha_get_config", "ha_list_entities", "esphome_list_devices"]) {
				const result = await client.callTool({ name, arguments: {} });
				expect(result.isError, name).toBe(true);
				expect(textOf(result), name).toContain("This key reaches no home yet");
				expect(textOf(result), name).toContain("vomehome_create_instance");
			}
			await client.close();
		});

		it("works on the home it creates, in the same session", async () => {
			const client = await connectNew();
			const created = JSON.parse(
				textOf(await client.callTool({ name: "vomehome_create_instance", arguments: { name: "Test home" } })).split("\n[")[0] ?? "{}"
			);
			expect(created.active_instance).toBe("inst-new");
			expect(created.note).toContain("ha_wait_until_running");
			expect(created.note).not.toContain("VOMEHOME_INSTANCES");
			const config = await client.callTool({ name: "ha_get_config", arguments: {} });
			expect(config.isError).toBeFalsy();
			expect(textOf(config)).toContain("Test home");
			await client.close();
		});

		it("sets a home up, uses it and takes it down in one session", async () => {
			const client = await connectNew();
			await client.callTool({ name: "vomehome_create_instance", arguments: { name: "Test home" } });
			expect((await client.callTool({ name: "ha_get_config", arguments: {} })).isError).toBeFalsy();
			const gone = await client.callTool({
				name: "vomehome_delete_instance",
				arguments: { instance_id: "inst-new", name: "Test home" }
			});
			expect(gone.isError).toBeFalsy();
			expect(newAccountHasHome).toBe(false);
			// Back to having no home, and saying so.
			const after = await client.callTool({ name: "ha_get_config", arguments: {} });
			expect(after.isError).toBe(true);
			expect(textOf(after)).toContain("This key reaches no home yet");
			await client.close();
		});

		it("starts the next session on that home, with no instructions about having none", async () => {
			newAccountHasHome = true;
			const client = await connectNew();
			expect(client.getInstructions()).not.toContain("no home yet");
			expect(client.getInstructions()).toContain("ha_get_guide");
			const listed = JSON.parse(textOf(await client.callTool({ name: "vomehome_list_instances", arguments: {} })).split("\n[")[0] ?? "{}");
			expect(listed.active_instance).toBe("inst-new");
			await client.close();
		});
	});

	describe("the owner's rules for the AI", () => {
		afterEach(() => {
			ownerRules = undefined;
		});

		async function connect(token = GOOD_TOKEN): Promise<Client> {
			const client = new Client({ name: "rules-test", version: "1" });
			await client.connect(
				new StreamableHTTPClientTransport(new URL(endpoint), {
					requestInit: { headers: { Authorization: `Bearer ${token}` } }
				})
			);
			return client;
		}

		it("opens the session with them, ahead of the guides, and puts them on the first replies", async () => {
			ownerRules = { account: "Ask before a restart.", key: "Dashboards only.", key_name: "Laptop" };
			const client = await connect();
			const instructions = client.getInstructions() ?? "";
			expect(instructions).toContain("Ask before a restart.");
			expect(instructions.indexOf("Dashboards only.")).toBeLessThan(instructions.indexOf("ha_get_guide"));
			const reply = await client.callTool({ name: "ha_get_guide", arguments: {} });
			const blocks = (reply.content as { text: string }[]).map((b) => b.text);
			expect(blocks[0]).not.toContain("[vome-rules]");
			expect(blocks.at(-1)).toContain('For this key ("Laptop")');
			await client.close();
		});

		it("says nothing when there are none, or the portal has no such route", async () => {
			for (const answer of [{ account: "", key: "", key_name: "Laptop" }, undefined]) {
				ownerRules = answer;
				const client = await connect();
				expect(client.getInstructions()).not.toContain("[vome-rules]");
				const reply = await client.callTool({ name: "ha_get_guide", arguments: {} });
				expect(JSON.stringify(reply.content)).not.toContain("[vome-rules]");
				await client.close();
			}
		});
	});

	it("refuses a non-initialize request that opens no session", async () => {
		const { status, body } = await post(
			endpoint,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ Authorization: `Bearer ${GOOD_TOKEN}` }
		);
		expect(status).toBe(400);
		expect(body).toContain("initialize request");
	});

	it("rejects an unknown session id", async () => {
		const { status, body } = await post(endpoint, initBody, {
			Authorization: `Bearer ${GOOD_TOKEN}`,
			"mcp-session-id": "11111111-2222-3333-4444-555555555555"
		});
		expect(status).toBe(404);
		expect(body).toContain("Unknown or expired MCP session");
	});

	it("binds a session to the token that opened it", async () => {
		const opened = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${GOOD_TOKEN}`
			},
			body: JSON.stringify(initBody)
		});
		const sessionId = opened.headers.get("mcp-session-id");
		expect(sessionId).toBeTruthy();
		await opened.body?.cancel();

		// A different token must not be able to drive somebody else's session.
		const { status, body } = await post(
			endpoint,
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{ Authorization: `Bearer ${NO_INSTANCE_TOKEN}`, "mcp-session-id": sessionId as string }
		);
		expect(status).toBe(403);
		expect(body).toContain("different token");
	});

	it("keeps the chosen instance across a reconnect", async () => {
		/**
		 * The reported bug: an agent switched to a second Home Assistant, the
		 * session was later rebuilt (idle reap, transport reconnect, restart),
		 * and the new context silently reset to the first instance — so the
		 * conversation carried on answering about the wrong house.
		 */
		const connect = async (): Promise<Client> => {
			const client = new Client({ name: "test", version: "1.0.0" });
			await client.connect(
				new StreamableHTTPClientTransport(new URL(endpoint), {
					requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
				})
			);
			return client;
		};
		const activeOf = async (client: Client): Promise<string> => {
			const result = await client.callTool({ name: "vomehome_list_instances", arguments: {} });
			return JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}").active_instance;
		};

		const first = await connect();
		expect(await activeOf(first)).toBe("inst-one");
		await first.callTool({
			name: "vomehome_use_instance",
			arguments: { instance_id: "inst-two" }
		});
		expect(await activeOf(first)).toBe("inst-two");
		await first.close();

		// A brand-new session for the same token must resume inst-two.
		const second = await connect();
		expect(await activeOf(second)).toBe("inst-two");
		const config = await second.callTool({ name: "ha_get_config", arguments: {} });
		expect((config.content as { text: string }[])[0]?.text).toContain("Test Cottage");
		await second.close();
	});

	it("does not let one client retarget another that shares the token", async () => {
		/**
		 * Reported from the field: switching instance in one process silently
		 * moved a *different* process onto the same house, and neither was told.
		 * The memory was keyed on the token alone, so every client holding it
		 * shared one active instance — an agent could end up acting on the
		 * wrong home without anything appearing to have changed.
		 */
		const connectAs = async (name: string): Promise<Client> => {
			const client = new Client({ name, version: "1.0.0" });
			await client.connect(
				new StreamableHTTPClientTransport(new URL(endpoint), {
					requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
				})
			);
			return client;
		};
		const activeOf = async (client: Client): Promise<string> => {
			const result = await client.callTool({ name: "vomehome_list_instances", arguments: {} });
			return JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}").active_instance;
		};

		const editor = await connectAs("editor-a");
		await editor.callTool({
			name: "vomehome_use_instance",
			arguments: { instance_id: "inst-two" }
		});
		expect(await activeOf(editor)).toBe("inst-two");

		// A different client on the same token is unaffected by that choice.
		const other = await connectAs("editor-b");
		expect(await activeOf(other)).toBe("inst-one");

		// And the one that chose still has its own choice.
		expect(await activeOf(editor)).toBe("inst-two");
		await editor.close();
		await other.close();
	});

	it("keeps the chosen instance across a restart of the server", async () => {
		/**
		 * Reported from use: the hosted server restarts on every deploy, and the
		 * remembered choice lived only in memory, so the next session for every
		 * client was back on the first house on the account.
		 */
		const stateDir = mkdtempSync(join(tmpdir(), "mcp-state-"));
		try {
			await server.close();
			server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
			const first = await connectTo(`http://127.0.0.1:${server.port}/mcp`);
			await first.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-two" } });
			expect(await activeOf(first)).toBe("inst-two");
			await first.close();

			await server.close();
			server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
			const after = await connectTo(`http://127.0.0.1:${server.port}/mcp`);
			expect(await activeOf(after)).toBe("inst-two");
			await after.close();

			// What is written down is a token hash and a client name, never the token.
			const saved = readFileSync(join(stateDir, "active-instances.json"), "utf8");
			expect(saved).toContain("inst-two");
			expect(saved).not.toContain(GOOD_TOKEN);
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
		}
	});

	describe("a session the server forgot", () => {
		/**
		 * Reported from use: a session reaped while idle, or lost to a deploy
		 * restart, ended the agent's Vome tools mid-task, because its client
		 * did not re-initialize on "Unknown or expired MCP session".
		 */
		const callWith = (url: string, sessionId: string, token = GOOD_TOKEN, id = 7) =>
			post(
				url,
				{ jsonrpc: "2.0", id, method: "tools/call", params: { name: "vomehome_list_instances", arguments: {} } },
				{ Authorization: `Bearer ${token}`, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
			);
		const sessionOf = (client: Client): string => (client.transport as StreamableHTTPClientTransport).sessionId as string;

		it("is revived after a restart, on the home it was on, and keeps working", async () => {
			const stateDir = mkdtempSync(join(tmpdir(), "mcp-state-"));
			try {
				await server.close();
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const first = await connectTo(`http://127.0.0.1:${server.port}/mcp`);
				await first.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-two" } });
				const sessionId = sessionOf(first);
				expect(sessionId).toBeTruthy();

				// The server restarts; the client still holds its session id.
				await server.close();
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const url = `http://127.0.0.1:${server.port}/mcp`;
				const again = await callWith(url, sessionId);
				expect(again.status).toBe(200);
				expect(again.body).toMatch(/active_instance\\?"\s*:\s*\\?"inst-two/);
				// The revived session is an ordinary one from then on.
				const next = await callWith(url, sessionId, GOOD_TOKEN, 8);
				expect(next.status).toBe(200);
				expect(server.sessionCount()).toBe(1);

				const saved = readFileSync(join(stateDir, "session-instances.json"), "utf8");
				expect(saved).toContain("inst-two");
				expect(saved).not.toContain(GOOD_TOKEN);
			} finally {
				rmSync(stateDir, { recursive: true, force: true });
			}
		});

		it("is not revived by another token holding its id", async () => {
			const stateDir = mkdtempSync(join(tmpdir(), "mcp-state-"));
			try {
				await server.close();
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const first = await connectTo(`http://127.0.0.1:${server.port}/mcp`);
				const sessionId = sessionOf(first);
				await server.close();
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const stranger = await callWith(`http://127.0.0.1:${server.port}/mcp`, sessionId, NO_INSTANCE_TOKEN);
				expect(stranger.status).toBe(404);
				expect(stranger.body).toContain("Unknown or expired MCP session");
			} finally {
				rmSync(stateDir, { recursive: true, force: true });
			}
		});

		it("is not revived once the client ended it", async () => {
			const client = await connectTo(endpoint);
			const sessionId = sessionOf(client);
			await (client.transport as StreamableHTTPClientTransport).terminateSession();
			const after = await callWith(endpoint, sessionId);
			expect(after.status).toBe(404);
		});

		it("stays expired when its home is no longer reachable by the token, rather than moving house", async () => {
			const stateDir = mkdtempSync(join(tmpdir(), "mcp-state-"));
			try {
				await server.close();
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const first = await connectTo(`http://127.0.0.1:${server.port}/mcp`);
				await first.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-two" } });
				const sessionId = sessionOf(first);
				await server.close();
				revokeSecondInstance = true;
				server = await startMcpHttpServer({ ...serveArgs(portal.url), stateDir }, silentLogger);
				const again = await callWith(`http://127.0.0.1:${server.port}/mcp`, sessionId);
				expect(again.status).toBe(404);
				expect(again.body).toContain("Unknown or expired MCP session");
			} finally {
				rmSync(stateDir, { recursive: true, force: true });
			}
		});
	});

	it("starts on the instance a client's config pins in the URL", async () => {
		/** Each project can say which house it is for: `?instance=` on the endpoint. */
		const pinned = await connectTo(`${endpoint}?instance=inst-two`);
		expect(await activeOf(pinned)).toBe("inst-two");
		// The pin is where it starts, not a lock: switching still works.
		await pinned.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-one" } });
		expect(await activeOf(pinned)).toBe("inst-one");
		await pinned.close();

		// And on reconnect the pin wins over that remembered switch: the config says where it starts.
		const again = await connectTo(`${endpoint}?instance=inst-two`);
		expect(await activeOf(again)).toBe("inst-two");
		await again.close();
	});

	it("lists three tools when the client's URL asks for the compact list, beside a pin", async () => {
		const client = await connectTo(`${endpoint}?instance=inst-two&tools=compact`);
		const names = (await client.listTools()).tools.map((tool) => tool.name);
		expect(names).toEqual(["ha_find_tools", "ha_use_read_tool", "ha_use_change_tool"]);
		expect(client.getInstructions()).toMatch(/ha_find_tools finds a tool/);
		const result = await client.callTool({ name: "ha_use_read_tool", arguments: { name: "ha_get_config" } });
		expect((result.content as { text: string }[])[0]?.text).toContain("Test Cottage");
		await client.close();
	});

	it("ignores a pin the token cannot reach", async () => {
		/** A pin is held to the grant like memory is: a revoked instance is never reached through it. */
		const client = await connectTo(`${endpoint}?instance=inst-elsewhere`);
		expect(await activeOf(client)).toBe("inst-one");
		await client.close();
	});

	describe("an offline starting instance", () => {
		/**
		 * Reported after a week of use: a retired relay instance, long
		 * disconnected, was the remembered target, so a session's first calls
		 * failed with 502s and nothing said why.
		 */
		const textsOf = (result: Awaited<ReturnType<Client["callTool"]>>): string[] =>
			(result.content as { text: string }[]).map((block) => block.text);
		const noticeOf = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
			textsOf(result).find((text) => text.startsWith("[vome-notice]")) ?? "";

		it("keeps a remembered choice that is offline, and says so loudly", async () => {
			const first = await connectTo(endpoint);
			await first.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-two" } });
			await first.close();

			offlineInstances.add("inst-two");
			const again = await connectTo(endpoint);
			const listed = await again.callTool({ name: "vomehome_list_instances", arguments: {} });
			const body = JSON.parse(textsOf(listed)[0] ?? "{}");
			// Not moved to another home behind the agent's back...
			expect(body.active_instance).toBe("inst-two");
			// ...but told, on the very first reply.
			expect(noticeOf(listed)).toMatch(/WARNING: this session is targeting inst-two \("Cottage"\), which is OFFLINE/);
			expect(noticeOf(listed)).toMatch(/relay is not connected/);
			expect(noticeOf(listed)).toMatch(/remembered from an earlier session/);
			expect(noticeOf(listed)).toMatch(/Online now: inst-one \("Home"\)/);
			// And the list itself flags it.
			const two = body.instances.find((row: { id: string }) => row.id === "inst-two");
			expect(two).toMatchObject({ offline: true, kind: "relay", live: { reachable: false } });
			expect(body.instances.find((row: { id: string }) => row.id === "inst-one").offline).toBeUndefined();
			expect(body.note).toMatch(/active instance inst-two is OFFLINE/);

			// A successful later reply is not nagged again.
			const second = await again.callTool({ name: "vomehome_list_instances", arguments: {} });
			expect(noticeOf(second)).toBe("");
			await again.close();
		});

		it("keeps a pinned instance that is offline, with the same warning", async () => {
			offlineInstances.add("inst-two");
			const pinned = await connectTo(`${endpoint}?instance=inst-two`);
			const result = await pinned.callTool({ name: "ha_get_config", arguments: {} });
			expect(textsOf(result)[0]).toContain("Test Cottage");
			expect(noticeOf(result)).toMatch(/pinned with \?instance=/);
			await pinned.close();
		});

		it("moves off an offline default nobody chose, says so, and does not remember it", async () => {
			offlineInstances.add("inst-one");
			const client = await connectTo(endpoint);
			const result = await client.callTool({ name: "ha_get_config", arguments: {} });
			// The call itself landed on the online home, and the stamp says where.
			expect(textsOf(result)[0]).toContain("Test Cottage");
			expect(textsOf(result).some((text) => text.includes("target=inst-two"))).toBe(true);
			expect(noticeOf(result)).toMatch(/started on inst-two \("Cottage"\), not inst-one \("Home"\)/);
			expect(noticeOf(result)).toMatch(/nobody had chosen it/);
			await client.close();

			// The fallback was not the caller's choice, so it is not where the next session starts.
			offlineInstances.clear();
			const next = await connectTo(endpoint);
			expect(await activeOf(next)).toBe("inst-one");
			await next.close();
		});

		it("does not second-guess a session whose first call chooses the instance", async () => {
			offlineInstances.add("inst-one");
			const client = await connectTo(endpoint);
			const chosen = await client.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-one" } });
			expect(noticeOf(chosen)).toBe("");
			expect(await activeOf(client)).toBe("inst-one");
			await client.close();
		});

		it("sends a first call that names the offline default there after the fallback, rather than answering from the other home", async () => {
			offlineInstances.add("inst-one");
			const client = await connectTo(endpoint);
			const result = await client.callTool({ name: "ha_get_config", arguments: { instance_id: "inst-one" } });
			// Answered by the home named, never by the fallback, and the stamp says the session stayed.
			expect(textsOf(result)[0]).toContain("Test Home");
			expect(textsOf(result).some((text) => text.includes("target=inst-one") && text.includes("session still on inst-two"))).toBe(true);
			expect(noticeOf(result)).toMatch(/switch with vomehome_use_instance/);
			expect(await activeOf(client)).toBe("inst-two");
			await client.close();
		});
	});

	describe("instance_id on a call", () => {
		const textsOf = (result: Awaited<ReturnType<Client["callTool"]>>): string[] =>
			(result.content as { text: string }[]).map((block) => block.text);
		it("routes that one call without moving the session or what the server remembers", async () => {
			const client = await connectTo(endpoint);
			const routed = await client.callTool({ name: "ha_get_config", arguments: { instance_id: "inst-two" } });
			expect(textsOf(routed)[0]).toContain("Test Cottage");
			expect(textsOf(routed).some((text) => text.includes("(this call only; session still on inst-one)"))).toBe(true);
			const plain = await client.callTool({ name: "ha_get_config", arguments: {} });
			expect(textsOf(plain)[0]).toContain("Test Home");
			expect(await activeOf(client)).toBe("inst-one");
			await client.close();

			// Nothing was remembered: the next session of this client starts where it did.
			const next = await connectTo(endpoint);
			expect(await activeOf(next)).toBe("inst-one");
			await next.close();
		});

		it("refuses an instance the token cannot reach", async () => {
			const client = await connectTo(endpoint);
			const result = await client.callTool({ name: "ha_get_config", arguments: { instance_id: "inst-nine" } });
			expect(result.isError).toBe(true);
			expect(textsOf(result)[0]).toMatch(/Known instances: inst-one, inst-two/);
			await client.close();
		});
	});

	it("sends progress while an ESPHome build runs, so the client keeps waiting", async () => {
		/**
		 * Claude Code abandons a tool call that sends nothing for 300s, and a first
		 * ESP-IDF build is silent for longer; a progress notification keeps it alive.
		 */
		const client = await connectTo(endpoint);
		const seen: { progress: number; message?: string }[] = [];
		const result = await client.callTool(
			{ name: "esphome_compile", arguments: { configuration: "lr.yaml" } },
			undefined,
			{ onprogress: (p) => seen.push({ progress: p.progress, message: p.message }) }
		);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen[0]?.message).toBe("[1/2] Building C object");
		expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}").success).toBe(true);
		await client.close();
	});

	it("does not resume an instance the token can no longer reach", async () => {
		/** A remembered choice must never outlive the grant behind it. */
		const client = new Client({ name: "test", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(endpoint), {
				requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
			})
		);
		await client.callTool({ name: "vomehome_use_instance", arguments: { instance_id: "inst-two" } });
		await client.close();

		// The portal now only offers inst-one for this token.
		revokeSecondInstance = true;
		const after = new Client({ name: "test", version: "1.0.0" });
		await after.connect(
			new StreamableHTTPClientTransport(new URL(endpoint), {
				requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
			})
		);
		const listed = await after.callTool({ name: "vomehome_list_instances", arguments: {} });
		const active = JSON.parse((listed.content as { text: string }[])[0]?.text ?? "{}").active_instance;
		expect(active).toBe("inst-one");
		await after.close();
	});

	it("completes a full session: discovery, tool list and a brokered HA call", async () => {
		const client = new Client({ name: "test", version: "1.0.0" });
		const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
			requestInit: { headers: { Authorization: `Bearer ${GOOD_TOKEN}` } }
		});
		await client.connect(transport);

		const { tools } = await client.listTools();
		expect(tools.length).toBeGreaterThan(40);
		expect(tools.map((tool) => tool.name)).toContain("ha_get_config");
		expect(server.sessionCount()).toBe(1);

		// Instance discovery must have selected the token's only instance, so a
		// brokered call works without an explicit vomehome_use_instance first.
		const result = await client.callTool({ name: "ha_get_config", arguments: {} });
		const text = (result.content as { text: string }[])[0]?.text ?? "";
		expect(text).toContain("2026.8.0");
		expect(text).toContain("Test Home");

		await client.close();
	});

	it("never reads its own disk for ha_upload_file, and gives a keyless upload link instead", async () => {
		// The hosted server's filesystem is Vome's, not the agent's: a file
		// that happens to exist here (package.json in the server's cwd) must
		// not be sent to the caller's home. What it can do is ask the portal
		// for a link the agent's own machine can send the file to.
		filesRequests.length = 0;
		const client = await connectTo(endpoint);
		const result = await client.callTool({
			name: "ha_upload_file",
			arguments: { instance_id: "inst-one", local_path: "package.json", path: "www/package.json" }
		});
		const text = (result.content as { text: string }[])[0]?.text ?? "";
		expect(result.isError).toBeFalsy();
		expect(text).toMatch(/hosted Vome MCP/);
		expect(text).toContain("curl -sS --data-binary @'package.json'");
		expect(text).toContain("https://vome.test/up/file/f1.inst-one.sig");
		expect(text).not.toContain("home-assistant-mcp");
		expect(filesRequests).toEqual(["/api/v1/instances/inst-one/ha/files/upload-link?path=www%2Fpackage.json"]);
		await client.close();
	});
});
