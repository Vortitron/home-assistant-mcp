/**
 * Minimal structural types for the Home Assistant REST + WebSocket payloads we
 * touch. These are intentionally permissive (Record<string, unknown> for the
 * open-ended bits) because Home Assistant attributes vary widely by integration.
 */

export interface HaState {
	entity_id: string;
	state: string;
	attributes: Record<string, unknown>;
	last_changed?: string;
	last_updated?: string;
	context?: Record<string, unknown>;
}

export interface HaConfig {
	version?: string;
	location_name?: string;
	time_zone?: string;
	components?: string[];
	unit_system?: Record<string, unknown>;
	config_dir?: string;
	state?: string;
	[key: string]: unknown;
}

export interface HaServiceField {
	name?: string;
	description?: string;
	required?: boolean;
	example?: unknown;
	selector?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface HaService {
	name?: string;
	description?: string;
	fields?: Record<string, HaServiceField>;
	target?: Record<string, unknown>;
	/** Present when the service can return a response; `optional: false` means it always does. */
	response?: { optional?: boolean };
	[key: string]: unknown;
}

export interface HaServiceDomain {
	domain: string;
	services: Record<string, HaService>;
}

export interface HaCheckConfigResult {
	result: string;
	errors: string | null;
	warnings?: string | null;
}

export interface HaApiStatus {
	message: string;
}

export interface HaLogbookEntry {
	when?: string;
	name?: string;
	message?: string;
	entity_id?: string;
	state?: string;
	domain?: string;
	context_user_id?: string | null;
	[key: string]: unknown;
}

export interface HaArea {
	area_id: string;
	name: string;
	floor_id?: string | null;
	icon?: string | null;
	aliases?: string[];
	labels?: string[];
	[key: string]: unknown;
}

export interface HaDevice {
	id: string;
	name?: string | null;
	name_by_user?: string | null;
	area_id?: string | null;
	manufacturer?: string | null;
	model?: string | null;
	sw_version?: string | null;
	disabled_by?: string | null;
	[key: string]: unknown;
}

export interface HaEntityRegistryEntry {
	entity_id: string;
	/**
	 * The platform's own id for the entity. Present in `as_partial_dict`, so
	 * `config/entity_registry/list` carries it — but treat it as optional: it
	 * is the key Home Assistant deletes helpers by, and code that relies on it
	 * must cope with a registry that does not return it.
	 */
	unique_id?: string;
	area_id?: string | null;
	device_id?: string | null;
	platform?: string;
	name?: string | null;
	original_name?: string | null;
	disabled_by?: string | null;
	hidden_by?: string | null;
	entity_category?: string | null;
	[key: string]: unknown;
}

/** A Home Assistant service target (entity/area/device/label selectors). */
export interface HaTarget {
	entity_id?: string | string[];
	area_id?: string | string[];
	device_id?: string | string[];
	label_id?: string | string[];
}

/**
 * One deduplicated record from Home Assistant's `system_log/list` WebSocket
 * command. Unlike the raw error log this is grouped: the same error logged 500
 * times is a single entry with `count: 500`.
 */
export interface HaSystemLogEntry {
	name?: string;
	message?: string | string[];
	level?: string;
	/** `[source_file, line_number]`. */
	source?: [string, number] | unknown[];
	/** Epoch seconds (float) of the most recent occurrence. */
	timestamp?: number;
	/** Epoch seconds (float) of the first occurrence. */
	first_occurred?: number;
	count?: number;
	exception?: string;
	[key: string]: unknown;
}

/** Short form of an automation/script run, from `trace/list`. */
export interface HaTraceSummary {
	run_id?: string;
	domain?: string;
	item_id?: string;
	timestamp?: { start?: string; finish?: string };
	state?: string;
	script_execution?: string;
	last_step?: string;
	error?: string;
	[key: string]: unknown;
}

/**
 * Full run detail from `trace/get`. `trace` maps a step path ("condition/0")
 * to the list of times that step executed in this run.
 */
export interface HaTraceDetail extends HaTraceSummary {
	trace?: Record<string, unknown[]>;
	config?: Record<string, unknown>;
	context?: Record<string, unknown>;
	variables?: Record<string, unknown>;
}
