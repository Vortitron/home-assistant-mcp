/**
 * Installing third-party code: the "Install third-party code" tick on a Vome
 * key (ha:code), HA_ALLOW_CODE locally. Mirrors the portal's
 * `ha_ws_command.code_install_needs_tick`; tests/codePolicy.test.ts keeps
 * the two tables in step.
 *
 * A dashboard resource is JavaScript the owner's browser runs with their
 * login; a Marketplace or HACS repository runs inside Core or the frontend;
 * an add-on is a container on the machine. Taking code out needs no tick,
 * nor does Vome's own add-on repository (slugs start with its hash).
 */

export const CODE_TICK_LABEL = "Install third-party code";
export const VOME_ADDON_PREFIX = "b1bff62e_";
const VOME_REPOSITORIES = new Set(["https://github.com/vortitron/vomesync"]);
const RESOURCE_INSTALLS = new Set(["lovelace/resources/create", "lovelace/resources/update"]);
const STORE_SAFE_SUFFIXES = [
	"/remove", "/uninstall", "/ignore", "/clear_new", "/acknowledge", "/refresh",
	"/update_information", "/hide"
];
const ADDON_INSTALL = /^\/(?:store\/)?addons\/([a-z0-9_-]+)\/(?:install|rebuild)$/;

/** True when this WebSocket command installs third-party code. `isRead` is the WS classification. */
export function codeInstallNeedsTick(
	type: string,
	command: Record<string, unknown> | undefined,
	isRead: (type: string, command?: Record<string, unknown>) => boolean
): boolean {
	if (RESOURCE_INSTALLS.has(type)) {
		return true;
	}
	if (type.startsWith("hacs/") || type.startsWith("marketplace/")) {
		if (isRead(type, command)) {
			return false;
		}
		return !STORE_SAFE_SUFFIXES.some((suffix) => type.endsWith(suffix));
	}
	if (type === "supervisor/api" && command) {
		const method = String(command.method ?? "get").toLowerCase();
		if (["get", "head", "options"].includes(method)) {
			return false;
		}
		const endpoint = String(command.endpoint ?? "").replace(/\/+$/, "");
		const match = ADDON_INSTALL.exec(endpoint);
		if (match) {
			return !(match[1] ?? "").startsWith(VOME_ADDON_PREFIX);
		}
		if (endpoint === "/store/repositories") {
			const data = (command.data && typeof command.data === "object" ? command.data : {}) as Record<string, unknown>;
			let repo = String(data.repository ?? "").trim().toLowerCase().replace(/\/+$/, "");
			if (repo.endsWith(".git")) {
				repo = repo.slice(0, -4);
			}
			return !VOME_REPOSITORIES.has(repo);
		}
	}
	return false;
}
