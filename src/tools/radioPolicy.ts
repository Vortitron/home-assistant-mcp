/**
 * Which Zigbee, Z-Wave, Matter and Thread commands change a radio network.
 *
 * Changing a radio network is more dangerous than ordinary configuration:
 * pairing mode lets any nearby device join the home, removing a node or
 * resetting a controller can break a house, and a network backup holds the
 * network key. Through Vome each of these needs the API key's own tick,
 * "Change Zigbee, Z-Wave, Matter and Thread networks" (ha:radio), as well as
 * ha:config on the home; the portal enforces it whatever this file says. In
 * direct mode (a raw Home Assistant token) this file *is* the guard, behind
 * HA_ALLOW_RADIO.
 *
 * The lists mirror the portal's (`portal/ha_ws_command.py` in VomeHome) and
 * use Home Assistant 2026.12's own command names. A radio command not named
 * here is treated as a change that needs the tick. Shared with the generic
 * WebSocket tool, which imports `radioWriteNeedsTick`.
 */

/** Namespaces of the radio integrations' WebSocket commands. */
export const RADIO_PREFIXES = ["zha/", "zwave_js/", "matter/", "thread/", "otbr/"] as const;

/** Integrations whose devices are radio nodes. */
export const RADIO_DOMAINS: ReadonlySet<string> = new Set(["zha", "zwave_js", "matter", "thread", "otbr"]);

/** Reads: need only read access. */
export const RADIO_READ_COMMANDS: ReadonlySet<string> = new Set([
	// ZHA
	"zha/configuration",
	"zha/device",
	"zha/devices",
	"zha/devices/bindable",
	"zha/devices/clusters",
	"zha/devices/clusters/attributes",
	"zha/devices/clusters/attributes/value",
	"zha/devices/clusters/commands",
	"zha/devices/groupable",
	"zha/group",
	"zha/groups",
	// Z-Wave JS
	"zwave_js/data_collection_status",
	"zwave_js/get_config_parameters",
	"zwave_js/get_log_config",
	"zwave_js/get_node_firmware_update_capabilities",
	"zwave_js/get_provisioning_entries",
	"zwave_js/get_raw_config_parameter",
	"zwave_js/is_any_ota_firmware_update_in_progress",
	"zwave_js/is_node_firmware_update_in_progress",
	"zwave_js/lookup_device",
	"zwave_js/network_neighbors",
	"zwave_js/network_status",
	"zwave_js/node_alerts",
	"zwave_js/node_capabilities",
	"zwave_js/node_metadata",
	"zwave_js/node_status",
	"zwave_js/parse_qr_code_string",
	"zwave_js/supports_feature",
	"zwave_js/try_parse_dsk_from_qr_code_string",
	// Matter
	"matter/network_topology",
	"matter/node_diagnostics",
	// Thread: names, channels and PAN ids, no keys.
	"thread/discover_routers",
	"thread/list_datasets"
]);

/**
 * Read-shaped, but each answer holds a network key (ZHA's settings and
 * backups, a Thread dataset's TLV, the border router's active dataset).
 * Not reads: they need the tick, like a backup does.
 */
export const RADIO_KEY_READS: ReadonlySet<string> = new Set([
	"zha/network/settings",
	"zha/network/backups/list",
	"thread/get_dataset_tlv",
	"otbr/info"
]);

/**
 * Changes that touch no membership, key or setting: re-interview, ping, a
 * topology scan, or stopping a pairing or exclusion. ha:config alone.
 */
export const RADIO_MAINTENANCE_COMMANDS: ReadonlySet<string> = new Set([
	"matter/interview_node",
	"matter/ping_node",
	"zha/topology/update",
	"zwave_js/refresh_node_info",
	"zwave_js/refresh_node_values",
	"zwave_js/refresh_node_cc_values",
	"zwave_js/check_for_config_updates",
	"zwave_js/stop_inclusion",
	"zwave_js/stop_exclusion"
]);

/**
 * Services that change a Zigbee or Z-Wave network the way the commands do:
 * open it for pairing, remove a node, change configuration parameters, or
 * send a raw cluster / command-class command (which can also reach a lock's
 * own commands through another entity of the same device).
 */
export const RADIO_SERVICES: ReadonlySet<string> = new Set([
	"zha.permit",
	"zha.remove",
	"zha.set_zigbee_cluster_attribute",
	"zha.issue_zigbee_cluster_command",
	"zha.issue_zigbee_group_command",
	"zwave_js.set_config_parameter",
	"zwave_js.bulk_set_partial_config_parameters",
	"zwave_js.set_value",
	"zwave_js.multicast_set_value",
	"zwave_js.invoke_cc_api"
]);

/** The tick's name on the key, as the owner sees it at vome.io. */
export const RADIO_TICK_LABEL = "Change Zigbee, Z-Wave, Matter and Thread networks";

/** True for a command in one of the radio integrations' namespaces. */
export function isRadioCommand(type: string): boolean {
	return typeof type === "string" && RADIO_PREFIXES.some((prefix) => type.startsWith(prefix));
}

/** True for a radio command that only reads (and holds no key). */
export function isRadioRead(type: string): boolean {
	return RADIO_READ_COMMANDS.has(type);
}

/**
 * True when `type` needs the radio tick (ha:radio through Vome, HA_ALLOW_RADIO
 * in direct mode). Every radio command that is not a read or harmless
 * maintenance does, key-bearing reads included. `zha/devices/permit` with a
 * duration of 0 (and no install code) closes the network, so it does not.
 */
export function radioWriteNeedsTick(type: string, command?: Record<string, unknown>): boolean {
	if (!isRadioCommand(type)) {
		return false;
	}
	if (RADIO_READ_COMMANDS.has(type) || RADIO_MAINTENANCE_COMMANDS.has(type)) {
		return false;
	}
	if (type === "zha/devices/permit" && command) {
		const pairing = ["install_code", "qr_code", "source_ieee"].some((key) => key in command);
		if (command.duration === 0 && !pairing) {
			return false;
		}
	}
	return true;
}

/** True when the service `domain.service` needs the radio tick. */
export function radioServiceNeedsTick(domain: string, service: string): boolean {
	return RADIO_SERVICES.has(`${domain.trim().toLowerCase()}.${service.trim().toLowerCase()}`);
}
