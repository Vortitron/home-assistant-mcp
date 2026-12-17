import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HaDevice } from "../ha/types.js";
import { evaluateConfigWrite, evaluateRadioWrite } from "../safety.js";
import { errorResult, jsonResult, paginate, runTool, toErrorMessage, type ToolContext } from "./helpers.js";
import { RADIO_DOMAINS, RADIO_TICK_LABEL } from "./radioPolicy.js";

/**
 * Zigbee (ZHA), Z-Wave (Z-Wave JS), Matter and Thread: their health, their
 * devices, pairing, removal and Z-Wave configuration parameters.
 *
 * Reads need only read access. Anything that changes a network needs, through
 * Vome, the API key's own "Change Zigbee, Z-Wave, Matter and Thread networks"
 * tick as well as ha:config on the home, and the portal refuses without it;
 * in direct mode HA_ALLOW_RADIO (off by default) stands in for the tick.
 * `ha_matter_reinterview` (registryEdits.ts) stays with ha:config alone.
 *
 * Built on Home Assistant 2026.12's own WebSocket commands. The edge cases of
 * Z-Wave parameter reads (a raw read of a sleeping node queues until it
 * wakes; the cache carries no timestamp) were learnt from
 * homeassistant-ai/ha-mcp's docs/zwave-parameter-reads.md (MIT).
 */

type Radio = "zigbee" | "zwave" | "matter";
const RADIOS = ["zigbee", "zwave", "matter"] as const;
const DOMAIN_OF: Record<Radio, string> = { zigbee: "zha", zwave: "zwave_js", matter: "matter" };
const RADIO_OF_DOMAIN: Record<string, Radio> = { zha: "zigbee", zwave_js: "zwave", matter: "matter" };

/** How many offline or weak devices a status names before it only counts. */
const NAMED_LIMIT = 20;
/** Below this ZHA LQI a link is called weak. A rough guide: radios scale LQI differently. */
const WEAK_LQI = 50;
/** ZHA permit-join: Home Assistant's own default and maximum. */
const PERMIT_DEFAULT_SECONDS = 60;
const PERMIT_MAX_SECONDS = 254;

const ZWAVE_NODE_STATUS: Record<number, string> = { 0: "unknown", 1: "asleep", 2: "awake", 3: "dead", 4: "alive" };
const ZWAVE_INCLUSION_STATE: Record<number, string> = {
	0: "idle",
	1: "including",
	2: "excluding",
	3: "busy",
	4: "smart_start"
};
const ZWAVE_CONTROLLER_STATUS: Record<number, string> = { 0: "ready", 1: "unresponsive", 2: "jammed" };
const ZWAVE_SECURITY_CLASS: Record<number, string> = {
	[-1]: "none",
	0: "S2_Unauthenticated",
	1: "S2_Authenticated",
	2: "S2_AccessControl",
	7: "S0_Legacy"
};
const SECURITY_CLASS_IDS = { S2_Unauthenticated: 0, S2_Authenticated: 1, S2_AccessControl: 2, S0_Legacy: 7 } as const;
/** Z-Wave JS inclusion strategies (zwave-js InclusionStrategy). */
const STRATEGY_S2 = 4;
/** A Z-Wave QR code's version: 0 is S2, 1 is SmartStart. */
const QR_SMART_START = 1;

interface ConfigEntry {
	entry_id: string;
	domain: string;
	title?: string;
	state?: string;
	disabled_by?: string | null;
	source?: string;
	[key: string]: unknown;
}

interface ZhaDevice {
	ieee: string;
	nwk?: number | string;
	name?: string;
	user_given_name?: string | null;
	manufacturer?: string | null;
	model?: string | null;
	device_type?: string;
	power_source?: string;
	lqi?: number | null;
	rssi?: number | null;
	last_seen?: string | null;
	available?: boolean;
	active_coordinator?: boolean;
	device_reg_id?: string;
	area_id?: string | null;
	[key: string]: unknown;
}

interface ZwaveNode {
	node_id: number;
	status?: number;
	ready?: boolean;
	is_secure?: boolean | null;
	is_routing?: boolean | null;
	highest_security_class?: number | null;
	is_controller_node?: boolean;
	has_firmware_update_cc?: boolean;
	[key: string]: unknown;
}

interface ZwaveNetworkStatus {
	client?: Record<string, unknown>;
	controller?: Record<string, unknown> & { nodes?: ZwaveNode[]; home_id?: number };
}

interface MatterTopologyNode {
	node_id?: number;
	ha_device_id?: string | null;
	available?: boolean;
	network_type?: string;
	role?: string;
	[key: string]: unknown;
}

interface ZwaveParameter {
	property: number;
	property_key?: number | null;
	endpoint?: number;
	configuration_value_type?: string;
	metadata?: {
		label?: string;
		description?: string;
		type?: string;
		min?: number | null;
		max?: number | null;
		unit?: string | null;
		writeable?: boolean;
		readable?: boolean;
		default?: unknown;
		states?: Record<string, string>;
	};
	value?: unknown;
}

function radioRefusal(ctx: ToolContext) {
	const decision = evaluateRadioWrite(ctx.instances.currentSafety());
	return decision.allowed ? null : errorResult(`Refused: ${decision.reason}`);
}

/** A broker refusal for want of the tick, said in the owner's words. */
function explainError(error: unknown): string {
	const message = toErrorMessage(error);
	if (/ha:radio/.test(message)) {
		return (
			`${message} This key may not change Zigbee, Z-Wave, Matter or Thread networks. The home's owner can ` +
			`allow it at vome.io: Account → API tokens → edit this key → tick "${RADIO_TICK_LABEL}".`
		);
	}
	return message;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
	try {
		return await fn();
	} catch (error) {
		return { error: explainError(error) };
	}
}

/** Enabled config entries of one integration, ignoring ignored discoveries. */
function liveEntries(entries: ConfigEntry[], domain: string): ConfigEntry[] {
	return entries.filter((e) => e.domain === domain && !e.disabled_by && e.source !== "ignore");
}

function deviceName(device: HaDevice | undefined): string | undefined {
	if (!device) return undefined;
	const name = device.name_by_user || device.name;
	return typeof name === "string" && name ? name : undefined;
}

function identifiers(device: HaDevice): [string, string][] {
	const raw = device.identifiers;
	return Array.isArray(raw)
		? raw.filter((pair): pair is [string, string] => Array.isArray(pair) && pair.length >= 2).map((p) => [String(p[0]), String(p[1])])
		: [];
}

/** The Z-Wave node id of a device: its `zwave_js` identifier is "<home id>-<node id>". */
function zwaveNodeId(device: HaDevice): { homeId: string; nodeId: number } | undefined {
	for (const [domain, value] of identifiers(device)) {
		const match = domain === "zwave_js" ? /^(\d+)-(\d+)$/.exec(value) : null;
		if (match && match[1] && match[2]) {
			return { homeId: match[1], nodeId: Number(match[2]) };
		}
	}
	return undefined;
}

function zwaveDeviceIndex(devices: HaDevice[]): Map<string, HaDevice> {
	const index = new Map<string, HaDevice>();
	for (const device of devices) {
		const node = zwaveNodeId(device);
		if (node) index.set(`${node.homeId}-${node.nodeId}`, device);
	}
	return index;
}

function named<T>(items: T[]): { items: T[]; more?: number } {
	return items.length > NAMED_LIMIT ? { items: items.slice(0, NAMED_LIMIT), more: items.length - NAMED_LIMIT } : { items };
}

async function readEntries(ctx: ToolContext): Promise<ConfigEntry[]> {
	const entries = await ctx.ws.sendCommand<ConfigEntry[]>({ type: "config_entries/get" });
	return Array.isArray(entries) ? entries : [];
}

function entryFor(entries: ConfigEntry[], radio: Radio, entryId?: string): ConfigEntry | string {
	const live = liveEntries(entries, DOMAIN_OF[radio]);
	if (entryId) {
		return live.find((e) => e.entry_id === entryId) ?? `No ${DOMAIN_OF[radio]} config entry '${entryId}' is set up.`;
	}
	if (live.length === 0) {
		return `This home has no ${radioName(radio)} integration (${DOMAIN_OF[radio]}) set up.`;
	}
	if (live.length > 1) {
		return `This home has ${live.length} ${radioName(radio)} controllers; say which with entry_id: ${live.map((e) => `${e.entry_id} (${e.title ?? ""})`).join(", ")}.`;
	}
	return live[0] as ConfigEntry;
}

function radioName(radio: Radio): string {
	return radio === "zigbee" ? "Zigbee (ZHA)" : radio === "zwave" ? "Z-Wave JS" : "Matter";
}

// ── Reads ────────────────────────────────────────────────────────────────

function zhaRow(d: ZhaDevice) {
	return {
		device_id: d.device_reg_id,
		name: d.user_given_name || d.name,
		ieee: d.ieee,
		type: d.device_type,
		power_source: d.power_source,
		available: d.available,
		lqi: d.lqi ?? null,
		rssi: d.rssi ?? null,
		last_seen: d.last_seen ?? null,
		manufacturer: d.manufacturer ?? undefined,
		model: d.model ?? undefined,
		area_id: d.area_id ?? undefined
	};
}

function isWeak(d: ZhaDevice): boolean {
	return typeof d.lqi === "number" && d.lqi < WEAK_LQI && d.device_type !== "Coordinator";
}

async function zigbeeStatus(ctx: ToolContext, devicesById: Map<string, HaDevice>) {
	const devices = await ctx.ws.sendCommand<ZhaDevice[]>({ type: "zha/devices" });
	const list = Array.isArray(devices) ? devices : [];
	const coordinator = list.find((d) => d.active_coordinator || d.device_type === "Coordinator");
	const members = list.filter((d) => d !== coordinator);
	const offline = members.filter((d) => d.available === false);
	const weak = members.filter((d) => d.available !== false && isWeak(d));
	const coordinatorDevice = coordinator?.device_reg_id ? devicesById.get(coordinator.device_reg_id) : undefined;
	return {
		devices: members.length,
		routers: members.filter((d) => d.device_type === "Router").length,
		end_devices: members.filter((d) => d.device_type === "EndDevice").length,
		offline: offline.length,
		weak_signal: weak.length,
		coordinator: coordinator
			? {
					ieee: coordinator.ieee,
					manufacturer: coordinator.manufacturer ?? undefined,
					model: coordinator.model ?? undefined,
					firmware: coordinatorDevice?.sw_version ?? undefined
				}
			: undefined,
		offline_devices: offline.length ? named(offline.map((d) => ({ device_id: d.device_reg_id, name: d.user_given_name || d.name, last_seen: d.last_seen ?? null }))) : undefined,
		weak_devices: weak.length ? named(weak.map((d) => ({ device_id: d.device_reg_id, name: d.user_given_name || d.name, lqi: d.lqi }))) : undefined,
		signal_note: weak.length ? `Weak means an LQI below ${WEAK_LQI}; radios scale LQI differently, so treat it as a rough guide.` : undefined
	};
}

function zwaveRows(status: ZwaveNetworkStatus, index: Map<string, HaDevice>) {
	const homeId = String(status.controller?.home_id ?? "");
	return (status.controller?.nodes ?? [])
		.filter((n) => !n.is_controller_node)
		.map((n) => {
			const device = index.get(`${homeId}-${n.node_id}`);
			return {
				device_id: device?.id,
				name: deviceName(device),
				node_id: n.node_id,
				status: ZWAVE_NODE_STATUS[n.status ?? 0] ?? String(n.status),
				ready: n.ready,
				security: ZWAVE_SECURITY_CLASS[n.highest_security_class ?? -1] ?? String(n.highest_security_class),
				routing: n.is_routing ?? undefined,
				firmware_updatable: n.has_firmware_update_cc ?? undefined
			};
		});
}

async function zwaveStatus(ctx: ToolContext, entry: ConfigEntry, index: Map<string, HaDevice>) {
	const status = await ctx.ws.sendCommand<ZwaveNetworkStatus>({ type: "zwave_js/network_status", entry_id: entry.entry_id });
	const controller = status.controller ?? {};
	const rows = zwaveRows(status, index);
	const dead = rows.filter((r) => r.status === "dead");
	const notReady = rows.filter((r) => r.status !== "dead" && r.ready === false);
	return {
		entry_id: entry.entry_id,
		title: entry.title,
		server: status.client?.state,
		driver_version: status.client?.driver_version,
		server_version: status.client?.server_version,
		controller: {
			firmware: controller.firmware_version,
			sdk_version: controller.sdk_version,
			rf_region: controller.rf_region,
			status: ZWAVE_CONTROLLER_STATUS[Number(controller.status)] ?? controller.status,
			inclusion: ZWAVE_INCLUSION_STATE[Number(controller.inclusion_state)] ?? controller.inclusion_state,
			rebuilding_routes: controller.is_rebuilding_routes || undefined
		},
		nodes: rows.length,
		dead: dead.length,
		asleep: rows.filter((r) => r.status === "asleep").length,
		not_ready: notReady.length,
		dead_nodes: dead.length ? named(dead.map((r) => ({ device_id: r.device_id, name: r.name, node_id: r.node_id }))) : undefined,
		not_ready_nodes: notReady.length ? named(notReady.map((r) => ({ device_id: r.device_id, name: r.name, node_id: r.node_id }))) : undefined,
		signal_note: "Z-Wave JS gives signal per node only as live statistics, which a single request cannot collect."
	};
}

async function matterNodes(ctx: ToolContext, entry: ConfigEntry, devices: HaDevice[]) {
	const byId = new Map(devices.map((d) => [d.id, d]));
	try {
		const topology = await ctx.ws.sendCommand<{ nodes?: MatterTopologyNode[] }>({ type: "matter/network_topology" });
		return {
			source: "topology" as const,
			rows: (topology.nodes ?? [])
				.filter((n) => n.node_id !== undefined && n.node_id !== null)
				.map((n) => ({
					device_id: n.ha_device_id ?? undefined,
					name: deviceName(n.ha_device_id ? byId.get(n.ha_device_id) : undefined),
					node_id: n.node_id,
					available: n.available,
					network: n.network_type,
					role: n.role
				}))
		};
	} catch (error) {
		// Older Matter servers have no topology: the device registry still knows the nodes.
		const rows = devices
			.filter((d) => Array.isArray(d.config_entries) && (d.config_entries as string[]).includes(entry.entry_id) && !d.via_device_id)
			.map((d) => ({ device_id: d.id, name: deviceName(d), node_id: undefined, available: undefined, network: undefined, role: undefined }));
		return { source: "registry" as const, rows, note: `No network topology (${toErrorMessage(error)}); listed from the device registry, without availability.` };
	}
}

async function matterStatus(ctx: ToolContext, entry: ConfigEntry, devices: HaDevice[]) {
	const nodes = await matterNodes(ctx, entry, devices);
	const offline = nodes.rows.filter((r) => r.available === false);
	return {
		entry_id: entry.entry_id,
		state: entry.state,
		nodes: nodes.rows.length,
		offline: nodes.source === "topology" ? offline.length : undefined,
		by_network: nodes.source === "topology" ? countBy(nodes.rows.map((r) => r.network ?? "unknown")) : undefined,
		offline_nodes: offline.length ? named(offline.map((r) => ({ device_id: r.device_id, name: r.name, node_id: r.node_id }))) : undefined,
		note: "note" in nodes ? nodes.note : undefined
	};
}

function countBy(values: string[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const v of values) out[v] = (out[v] ?? 0) + 1;
	return out;
}

async function threadStatus(ctx: ToolContext, entries: ConfigEntry[]) {
	const listed = await ctx.ws.sendCommand<{ datasets?: Record<string, unknown>[] }>({ type: "thread/list_datasets" });
	const datasets = (listed.datasets ?? []).map((d) => ({
		network_name: d.network_name,
		channel: d.channel,
		pan_id: d.pan_id,
		extended_pan_id: d.extended_pan_id,
		preferred: d.preferred,
		source: d.source
	}));
	return {
		datasets,
		preferred_network: datasets.find((d) => d.preferred)?.network_name,
		border_routers: liveEntries(entries, "otbr").map((e) => ({ entry_id: e.entry_id, title: e.title, state: e.state })),
		note: "Datasets are listed without their keys; a dataset's TLV holds the network key and is not read here."
	};
}

/** Zigbee2MQTT runs its own network: name it so nobody looks for it in ZHA. */
function zigbee2mqtt(devices: HaDevice[]) {
	const bridges = devices.filter((d) => d.manufacturer === "Zigbee2MQTT" || identifiers(d).some(([dom, v]) => dom === "mqtt" && v.startsWith("zigbee2mqtt_bridge")));
	if (bridges.length === 0) return undefined;
	const bridgeIds = new Set(bridges.map((b) => b.id));
	return {
		bridges: bridges.map((b) => ({ device_id: b.id, name: deviceName(b), version: b.sw_version ?? undefined })),
		devices: devices.filter((d) => typeof d.via_device_id === "string" && bridgeIds.has(d.via_device_id)).length,
		note: "Zigbee2MQTT keeps its own network outside Home Assistant's radio integrations: pair, remove and read its health in its own frontend. These tools do not manage it."
	};
}

// ── Registration ─────────────────────────────────────────────────────────

const RADIO_ARG = z.enum(RADIOS);

export function registerRadioTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"ha_radio_status",
		{
			title: "Zigbee, Z-Wave, Matter and Thread health",
			description:
				"Health of the home's radio networks in one read: for Zigbee (ZHA), device count, offline devices, " +
				"weak links (LQI) and the coordinator's model and firmware; for each Z-Wave JS controller, server and " +
				"driver versions, controller firmware, region, whether it is including, and dead, asleep and not-ready " +
				"nodes; for Matter, nodes and offline nodes by network (Thread, Wi-Fi, Ethernet); for Thread, the " +
				"datasets (without keys) and border routers; and any repair Home Assistant raised for them. Says when " +
				"the home uses Zigbee2MQTT instead, which keeps its own network. Compact: offline and weak devices are " +
				"named up to 20; ha_radio_devices lists every device of one radio. Read-only (ha:read).",
			inputSchema: {
				radio: z.enum(["zigbee", "zwave", "matter", "thread"]).optional().describe("Only this radio. Default: every radio the home has.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ radio }) =>
			runTool(ctx.logger, "ha_radio_status", async () => {
				const [entries, devices] = await Promise.all([readEntries(ctx), ctx.ws.listDevices()]);
				const devicesById = new Map(devices.map((d) => [d.id, d]));
				const want = (r: string) => !radio || radio === r;
				const out: Record<string, unknown> = {};
				const zha = liveEntries(entries, "zha");
				if (want("zigbee") && zha.length) {
					out.zigbee = await guarded(() => zigbeeStatus(ctx, devicesById));
				}
				const z2m = want("zigbee") ? zigbee2mqtt(devices) : undefined;
				if (z2m) out.zigbee2mqtt = z2m;
				const zwave = liveEntries(entries, "zwave_js");
				if (want("zwave") && zwave.length) {
					const index = zwaveDeviceIndex(devices);
					out.zwave = await Promise.all(zwave.map((entry) => guarded(() => zwaveStatus(ctx, entry, index))));
				}
				const matter = liveEntries(entries, "matter")[0];
				if (want("matter") && matter) {
					out.matter = await guarded(() => matterStatus(ctx, matter, devices));
				}
				if (want("thread") && (liveEntries(entries, "thread").length || liveEntries(entries, "otbr").length)) {
					out.thread = await guarded(() => threadStatus(ctx, entries));
				}
				const foundAny = Object.keys(out).length > 0;
				const issues = await guarded(async () => {
					const listed = await ctx.ws.sendCommand<{ issues?: Record<string, unknown>[] }>({ type: "repairs/list_issues" });
					return (listed.issues ?? [])
						.filter((i) => !i.ignored && (RADIO_DOMAINS.has(String(i.domain)) || RADIO_DOMAINS.has(String(i.issue_domain ?? ""))))
						.map((i) => ({ domain: i.domain, issue_id: i.issue_id, translation_key: i.translation_key, severity: i.severity }));
				});
				if (Array.isArray(issues) ? issues.length : true) out.repairs = issues;
				if (!foundAny) {
					out.none_found = radio
						? `This home has no ${radio} network set up in Home Assistant.`
						: "This home has no Zigbee (ZHA), Z-Wave, Matter or Thread integration set up, and no Zigbee2MQTT bridge.";
				}
				return jsonResult(out);
			})
	);

	server.registerTool(
		"ha_radio_devices",
		{
			title: "Devices on one radio network",
			description:
				"Every device on one radio network with its health. zigbee: device_id, IEEE, type (router / end " +
				"device), power source, available, LQI, RSSI, last seen. zwave: device_id, node id, status (alive, " +
				"asleep, dead), ready, security class, routing. matter: device_id, node id, available, network " +
				"(thread / wifi / ethernet), role. problems_only keeps offline, dead, not-ready and weak ones. " +
				"Paged: pass next_offset back for more. Read-only (ha:read).",
			inputSchema: {
				radio: RADIO_ARG.describe("Which network."),
				entry_id: z.string().optional().describe("Z-Wave only: which controller, when the home has more than one."),
				problems_only: z.boolean().optional().describe("Only devices that are offline, dead, not ready, or (Zigbee) weak."),
				limit: z.number().int().positive().optional().describe("Rows per page (default and maximum: the server's MAX_RESULTS)."),
				offset: z.number().int().min(0).optional().describe("Where to start, from next_offset.")
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		async ({ radio, entry_id, problems_only, limit, offset }) =>
			runTool(ctx.logger, "ha_radio_devices", async () => {
				const entries = await readEntries(ctx);
				const entry = entryFor(entries, radio, entry_id);
				if (typeof entry === "string") return errorResult(entry);
				let rows: Record<string, unknown>[];
				let note: string | undefined;
				if (radio === "zigbee") {
					const devices = await ctx.ws.sendCommand<ZhaDevice[]>({ type: "zha/devices" });
					rows = (Array.isArray(devices) ? devices : [])
						.filter((d) => !problems_only || d.available === false || isWeak(d))
						.map(zhaRow);
				} else if (radio === "zwave") {
					const [status, devices] = await Promise.all([
						ctx.ws.sendCommand<ZwaveNetworkStatus>({ type: "zwave_js/network_status", entry_id: entry.entry_id }),
						ctx.ws.listDevices()
					]);
					rows = zwaveRows(status, zwaveDeviceIndex(devices)).filter(
						(r) => !problems_only || r.status === "dead" || r.ready === false
					);
				} else {
					const devices = await ctx.ws.listDevices();
					const nodes = await matterNodes(ctx, entry, devices);
					rows = nodes.rows.filter((r) => !problems_only || r.available === false);
					note = "note" in nodes ? nodes.note : undefined;
				}
				const page = paginate(rows, { offset, limit, cap: ctx.config.maxResults });
				return jsonResult({ radio, ...(note ? { note } : {}), ...page });
			})
	);

	server.registerTool(
		"ha_radio_pair",
		{
			title: "Pair a Zigbee, Z-Wave or Matter device",
			description:
				"Start (or stop) pairing a device. Pairing lets nearby devices join the home's network, so it needs " +
				`the key's own "${RADIO_TICK_LABEL}" tick and ha:config through Vome (HA_ALLOW_RADIO in direct mode); ` +
				"a refusal says which tick to ask the owner for. zigbee: opens the network for duration_seconds " +
				"(default 60, at most 254), then it closes on its own; via_device_id joins through one router; code " +
				"takes an install-code QR, or install_code + device_ieee. zwave: inclusion takes the first device put " +
				"in pairing mode and then ends. Best with code, the device's Z-Wave QR text (starts 90…): a SmartStart " +
				"code is provisioned and the device joins whenever it is powered; an S2 code includes it securely with " +
				"no prompts. Without a code, an S2 device asks for its security classes and PIN while it joins, which " +
				"this tool cannot see: answer within about a minute with action 'grant' (the classes the device " +
				"asks for, from its manual) then 'enter_pin' (the five digits under its QR code). matter: commissions " +
				"with the setup code (the QR text MT:… or the 11/21-digit code); network_only for a device already on " +
				"Wi-Fi/Thread or opened by another app; it can take a minute or two, and if the call times out it may " +
				"still finish, so check ha_radio_devices. action 'stop' closes Zigbee or stops Z-Wave inclusion " +
				"(no tick needed to stop).",
			inputSchema: {
				radio: RADIO_ARG.describe("Which network."),
				action: z.enum(["start", "stop", "grant", "enter_pin"]).optional().describe("Default start."),
				duration_seconds: z.number().int().min(1).max(PERMIT_MAX_SECONDS).optional().describe("Zigbee: how long the network stays open (default 60)."),
				via_device_id: z.string().optional().describe("Zigbee: join through this router (Home Assistant device id)."),
				code: z.string().min(1).max(512).optional().describe("Zigbee install-code QR, Z-Wave QR text, or Matter setup code."),
				install_code: z.string().optional().describe("Zigbee: the device's install code, with device_ieee."),
				device_ieee: z.string().optional().describe("Zigbee: the joining device's IEEE address, with install_code."),
				network_only: z.boolean().optional().describe("Matter: the device is already on the network (no Bluetooth)."),
				entry_id: z.string().optional().describe("Z-Wave: which controller, when there is more than one."),
				security_classes: z
					.array(z.enum(["S2_Unauthenticated", "S2_Authenticated", "S2_AccessControl", "S0_Legacy"]))
					.optional()
					.describe("Z-Wave action 'grant': the classes to grant."),
				pin: z.string().regex(/^\d{5}$/).optional().describe("Z-Wave action 'enter_pin': the five-digit PIN.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async (args) =>
			runTool(ctx.logger, "ha_radio_pair", async () => {
				const action = args.action ?? "start";
				// Stopping a pairing closes the network again: config writes are enough.
				const decision =
					action === "stop"
						? evaluateConfigWrite(ctx.instances.currentSafety())
						: evaluateRadioWrite(ctx.instances.currentSafety());
				if (!decision.allowed) return errorResult(`Refused: ${decision.reason}`);
				const entries = await readEntries(ctx);
				const entry = entryFor(entries, args.radio, args.entry_id);
				if (typeof entry === "string") return errorResult(entry);
				try {
					return await pair(ctx, entry, { ...args, action });
				} catch (error) {
					return errorResult(`Tool 'ha_radio_pair' failed: ${explainError(error)}`);
				}
			})
	);

	server.registerTool(
		"ha_radio_remove",
		{
			title: "Remove a Zigbee, Z-Wave or Matter device",
			description:
				"Take a device off its radio network. Without confirm: true it only says what would be removed and " +
				"how (name, model, area, entity count), changing nothing; call again with confirm: true to do it. " +
				"zigbee: the device leaves the network. zwave: a dead node is removed outright; a working one is " +
				"removed by exclusion, which waits for someone to press the device's pairing button and removes " +
				"whichever device is pressed. matter: the node leaves Home Assistant's fabric (a bridged device " +
				"can't be removed alone). The coordinator or controller itself is refused. Removing needs the key's " +
				`"${RADIO_TICK_LABEL}" tick and ha:config through Vome (HA_ALLOW_RADIO in direct mode).`,
			inputSchema: {
				device_id: z.string().min(1).describe("Home Assistant device id (ha_radio_devices or ha_list_devices)."),
				confirm: z.boolean().optional().describe("true to remove; otherwise only describe what would be removed.")
			},
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
		},
		async ({ device_id, confirm }) =>
			runTool(ctx.logger, "ha_radio_remove", async () => {
				const [entries, devices] = await Promise.all([readEntries(ctx), ctx.ws.listDevices()]);
				const device = devices.find((d) => d.id === device_id);
				if (!device) return errorResult(`No device '${device_id}'. Find it with ha_radio_devices or ha_list_devices.`);
				const deviceEntries = Array.isArray(device.config_entries) ? (device.config_entries as string[]) : [];
				const entry = entries.find((e) => deviceEntries.includes(e.entry_id) && RADIO_OF_DOMAIN[e.domain]);
				if (!entry) {
					return errorResult(`'${deviceName(device) ?? device_id}' is not a Zigbee (ZHA), Z-Wave JS or Matter device.`);
				}
				const radio = RADIO_OF_DOMAIN[entry.domain] as Radio;
				const plan = await removalPlan(ctx, radio, entry, device);
				if (typeof plan === "string") return errorResult(plan);
				const entities = await guarded(async () => (await ctx.ws.listEntities()).filter((e) => e.device_id === device_id).length);
				const described = {
					device_id,
					name: deviceName(device),
					manufacturer: device.manufacturer ?? undefined,
					model: device.model ?? undefined,
					area_id: device.area_id ?? undefined,
					radio,
					entities: typeof entities === "number" ? entities : undefined,
					how: plan.how
				};
				if (confirm !== true) {
					return jsonResult({ removed: false, would_remove: described, next: "Nothing was changed. Call again with confirm: true to remove it." });
				}
				const refusal = radioRefusal(ctx);
				if (refusal) return refusal;
				try {
					await plan.run();
				} catch (error) {
					return errorResult(`Tool 'ha_radio_remove' failed: ${explainError(error)}`);
				}
				return jsonResult({ removed: plan.waits ? "waiting" : true, device: described, ...(plan.next ? { next: plan.next } : {}) });
			})
	);

	server.registerTool(
		"ha_zwave_config_parameters",
		{
			title: "Z-Wave configuration parameters",
			description:
				"A Z-Wave device's configuration parameters. action 'list' (default): every parameter Z-Wave JS " +
				"has cached, with label, value, unit, range, default, named states and whether it can be written; " +
				"the cache carries no age, and an asleep device's values may be old. action 'read': asks the device " +
				"itself for one parameter (root endpoint); a sleeping device answers when it wakes, so a timeout " +
				"changed nothing but the request may still be queued: wake it and wait before retrying. action " +
				"'set': writes one parameter, checked first against the cached range and states; 'queued' means the " +
				"device is asleep and takes it when it wakes. Reading needs ha:read; setting changes how the device " +
				`behaves, so it needs the key's "${RADIO_TICK_LABEL}" tick and ha:config through Vome ` +
				"(HA_ALLOW_RADIO in direct mode).",
			inputSchema: {
				device_id: z.string().min(1).describe("Home Assistant device id of the Z-Wave device."),
				action: z.enum(["list", "read", "set"]).optional().describe("Default list."),
				property: z.number().int().min(0).optional().describe("Parameter number. Filters 'list'; required for 'read' and 'set'."),
				property_key: z.number().int().optional().describe("'set': a partial parameter's key (bit mask), from 'list'."),
				endpoint: z.number().int().min(0).optional().describe("'set': endpoint (default 0)."),
				value: z.number().int().optional().describe("'set': the new value.")
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
		},
		async ({ device_id, action, property, property_key, endpoint, value }) =>
			runTool(ctx.logger, "ha_zwave_config_parameters", async () => {
				const chosen = action ?? "list";
				if (chosen === "read") {
					if (property === undefined) return errorResult("'read' needs property (the parameter number).");
					const answer = await ctx.ws.sendCommand<{ value?: unknown }>({ type: "zwave_js/get_raw_config_parameter", device_id, property });
					return jsonResult({ device_id, property, value: answer?.value, source: "device" });
				}
				if (chosen === "set") {
					if (property === undefined || value === undefined) return errorResult("'set' needs property and value.");
					const refusal = radioRefusal(ctx);
					if (refusal) return refusal;
					const params = await readParameters(ctx, device_id);
					const match = params.find(
						(p) => p.property === property && (p.endpoint ?? 0) === (endpoint ?? 0) && (property_key === undefined || p.property_key === property_key)
					);
					const problem = match ? checkValue(match, value) : undefined;
					if (problem) return errorResult(`Refused: ${problem}`);
					try {
						const result = await ctx.ws.sendCommand<{ value_id?: string; status?: string }>({
							type: "zwave_js/set_config_parameter",
							device_id,
							property,
							endpoint: endpoint ?? 0,
							...(property_key === undefined ? {} : { property_key }),
							value
						});
						return jsonResult({
							device_id,
							property,
							...(property_key === undefined ? {} : { property_key }),
							value,
							previous: match?.value,
							status: result?.status,
							...(result?.status === "queued" ? { note: "The device is asleep: it takes the value when it next wakes." } : {})
						});
					} catch (error) {
						return errorResult(`Tool 'ha_zwave_config_parameters' failed: ${explainError(error)}`);
					}
				}
				const params = await readParameters(ctx, device_id);
				const rows = params
					.filter((p) => property === undefined || p.property === property)
					.sort((a, b) => a.property - b.property || (a.endpoint ?? 0) - (b.endpoint ?? 0) || (a.property_key ?? 0) - (b.property_key ?? 0))
					.map((p) => ({
						property: p.property,
						...(p.property_key === undefined || p.property_key === null ? {} : { property_key: p.property_key }),
						...(p.endpoint ? { endpoint: p.endpoint } : {}),
						label: p.metadata?.label,
						value: p.value,
						unit: p.metadata?.unit ?? undefined,
						min: p.metadata?.min ?? undefined,
						max: p.metadata?.max ?? undefined,
						default: p.metadata?.default,
						states: p.metadata?.states,
						writeable: p.metadata?.writeable,
						description: p.metadata?.description || undefined
					}));
				return jsonResult({ device_id, source: "cache", count: rows.length, parameters: rows });
			})
	);
}

// ── Actions ──────────────────────────────────────────────────────────────

interface PairArgs {
	radio: Radio;
	action: "start" | "stop" | "grant" | "enter_pin";
	duration_seconds?: number;
	via_device_id?: string;
	code?: string;
	install_code?: string;
	device_ieee?: string;
	network_only?: boolean;
	security_classes?: (keyof typeof SECURITY_CLASS_IDS)[];
	pin?: string;
}

async function pair(ctx: ToolContext, entry: ConfigEntry, args: PairArgs) {
	const { radio, action } = args;
	if (radio === "zigbee") {
		if (action === "grant" || action === "enter_pin") return errorResult(`'${action}' is for Z-Wave S2 only.`);
		if (action === "stop") {
			await ctx.ws.sendCommand({ type: "zha/devices/permit", duration: 0 });
			return jsonResult({ radio, pairing: false, note: "The Zigbee network is closed to new devices." });
		}
		const duration = args.duration_seconds ?? PERMIT_DEFAULT_SECONDS;
		const command: Record<string, unknown> = { type: "zha/devices/permit", duration };
		if (args.via_device_id) {
			const devices = await ctx.ws.sendCommand<ZhaDevice[]>({ type: "zha/devices" });
			const router = (devices ?? []).find((d) => d.device_reg_id === args.via_device_id);
			if (!router) return errorResult(`via_device_id '${args.via_device_id}' is not a Zigbee device on this home.`);
			command.ieee = router.ieee;
		}
		if (args.install_code || args.device_ieee) {
			if (!args.install_code || !args.device_ieee) return errorResult("install_code and device_ieee go together.");
			command.source_ieee = args.device_ieee;
			command.install_code = args.install_code;
		} else if (args.code) {
			command.qr_code = args.code;
		}
		await ctx.ws.sendCommand(command);
		return jsonResult({
			radio,
			pairing: true,
			open_for_seconds: duration,
			next:
				`Put the device in pairing mode now. The network closes by itself after ${duration} s (or stop it with ` +
				"action 'stop'). Then look for it with ha_radio_devices radio='zigbee'."
		});
	}
	if (radio === "zwave") {
		const base = { entry_id: entry.entry_id };
		if (action === "stop") {
			await ctx.ws.sendCommand({ type: "zwave_js/stop_inclusion", ...base });
			return jsonResult({ radio, pairing: false, note: "Z-Wave inclusion stopped." });
		}
		if (action === "grant") {
			const classes = args.security_classes ?? [];
			if (classes.length === 0) return errorResult("'grant' needs security_classes: the ones the device asks for.");
			await ctx.ws.sendCommand({
				type: "zwave_js/grant_security_classes",
				...base,
				security_classes: classes.map((c) => SECURITY_CLASS_IDS[c]),
				client_side_auth: false
			});
			return jsonResult({ radio, granted: classes, next: "If the device asks for its PIN, call again with action 'enter_pin'." });
		}
		if (action === "enter_pin") {
			if (!args.pin) return errorResult("'enter_pin' needs pin: the five digits under the device's QR code.");
			await ctx.ws.sendCommand({ type: "zwave_js/validate_dsk_and_enter_pin", ...base, pin: args.pin });
			return jsonResult({ radio, pin_entered: true, next: "Check it joined with ha_radio_devices radio='zwave'." });
		}
		if (args.code) {
			const info = await ctx.ws.sendCommand<Record<string, unknown>>({ type: "zwave_js/parse_qr_code_string", ...base, qr_code_string: args.code });
			if (info?.version === QR_SMART_START) {
				await ctx.ws.sendCommand({ type: "zwave_js/provision_smart_start_node", ...base, qr_provisioning_information: info });
				return jsonResult({
					radio,
					provisioned: true,
					smart_start: true,
					next: "Power the device on (or reset it): it joins by itself, securely, within a few minutes. Check with ha_radio_devices radio='zwave'."
				});
			}
			await ctx.ws.sendCommand({ type: "zwave_js/add_node", ...base, inclusion_strategy: STRATEGY_S2, qr_provisioning_information: info });
			return jsonResult({
				radio,
				pairing: true,
				secure: "S2, from the QR code",
				next: "Put the device in pairing mode now. Inclusion takes that device and ends. Check with ha_radio_devices radio='zwave'."
			});
		}
		await ctx.ws.sendCommand({ type: "zwave_js/add_node", ...base });
		return jsonResult({
			radio,
			pairing: true,
			next:
				"Put the device in pairing mode now. Inclusion takes the first device it hears and then ends; stop it with " +
				"action 'stop' if none joins. An S2 device then asks for its security classes and PIN: answer with " +
				"action 'grant' and then 'enter_pin' within about a minute, or it joins without S2 security."
		});
	}
	// Matter
	if (action !== "start") return errorResult(`Matter has no '${action}': commissioning is one call per device.`);
	if (!args.code) return errorResult("Matter needs code: the setup code (QR text MT:… or the 11/21-digit code).");
	try {
		await ctx.ws.sendCommand({ type: "matter/commission", code: args.code, ...(args.network_only ? { network_only: true } : {}) });
	} catch (error) {
		// Commissioning answers only when it is done, which can outlast the wait.
		if (/timed? ?out|\b504\b/i.test(toErrorMessage(error))) {
			return jsonResult({
				radio,
				commissioned: "unknown",
				note: "No answer in time; commissioning may still finish. Check with ha_radio_devices radio='matter' in a minute before trying again."
			});
		}
		throw error;
	}
	return jsonResult({ radio, commissioned: true, next: "Find it with ha_radio_devices radio='matter'." });
}

interface RemovalPlan {
	how: string;
	run: () => Promise<unknown>;
	waits?: boolean;
	next?: string;
}

async function removalPlan(ctx: ToolContext, radio: Radio, entry: ConfigEntry, device: HaDevice): Promise<RemovalPlan | string> {
	if (radio === "zigbee") {
		const devices = await ctx.ws.sendCommand<ZhaDevice[]>({ type: "zha/devices" });
		const zha = (devices ?? []).find((d) => d.device_reg_id === device.id);
		if (!zha) return `Home Assistant's Zigbee integration does not know '${deviceName(device) ?? device.id}' any more.`;
		if (zha.active_coordinator || zha.device_type === "Coordinator") return "That is the Zigbee coordinator itself; it cannot be removed from its own network.";
		return {
			how: `ZHA removes ${zha.ieee} from the Zigbee network (zha.remove).`,
			run: () => ctx.rest.callService("zha", "remove", { ieee: zha.ieee })
		};
	}
	if (radio === "zwave") {
		const node = zwaveNodeId(device);
		if (!node) return `'${deviceName(device) ?? device.id}' has no Z-Wave node id.`;
		const status = await ctx.ws.sendCommand<ZwaveNode>({ type: "zwave_js/node_status", device_id: device.id });
		if (status?.is_controller_node) return "That is the Z-Wave controller itself; it cannot be removed from its own network.";
		if (status?.status === 3) {
			return {
				how: `Node ${node.nodeId} is dead, so Z-Wave JS removes it outright (remove failed node).`,
				run: () => ctx.ws.sendCommand({ type: "zwave_js/remove_failed_node", device_id: device.id })
			};
		}
		return {
			how:
				`Node ${node.nodeId} is working, so it is removed by exclusion: the controller listens, and whichever device ` +
				"has its pairing button pressed next is removed, this one or not.",
			run: () => ctx.ws.sendCommand({ type: "zwave_js/remove_node", entry_id: entry.entry_id }),
			waits: true,
			next: "Press the device's pairing button now (its manual says how to exclude it). Exclusion ends after one device; stop it with ha_radio_pair radio='zwave' action='stop'. Check with ha_radio_devices."
		};
	}
	if (device.via_device_id) {
		return `'${deviceName(device) ?? device.id}' is bridged through another Matter device; remove it in the bridge's own app.`;
	}
	return {
		how: "The node leaves Home Assistant's Matter fabric and its device is removed (a factory reset is needed to pair it again).",
		run: () => ctx.ws.sendCommand({ type: "config/device_registry/remove_config_entry", device_id: device.id, config_entry_id: entry.entry_id })
	};
}

async function readParameters(ctx: ToolContext, deviceId: string): Promise<ZwaveParameter[]> {
	const raw = await ctx.ws.sendCommand<Record<string, ZwaveParameter>>({ type: "zwave_js/get_config_parameters", device_id: deviceId });
	return raw && typeof raw === "object" ? Object.values(raw) : [];
}

/** Why `value` cannot go into `param`, judged by its cached metadata, or undefined. */
function checkValue(param: ZwaveParameter, value: number): string | undefined {
	const meta = param.metadata ?? {};
	const label = meta.label ? `'${meta.label}' (parameter ${param.property})` : `parameter ${param.property}`;
	if (meta.writeable === false) return `${label} is read-only.`;
	if (meta.states && Object.keys(meta.states).length > 0 && meta.min == null && meta.max == null) {
		if (!(String(value) in meta.states)) {
			return `${label} takes one of: ${Object.entries(meta.states).map(([v, name]) => `${v} (${name})`).join(", ")}.`;
		}
		return undefined;
	}
	if (typeof meta.min === "number" && value < meta.min) return `${label} is at least ${meta.min}.`;
	if (typeof meta.max === "number" && value > meta.max) return `${label} is at most ${meta.max}.`;
	return undefined;
}
