/**
 * Best-practice check for automations, scripts and dashboards as they are
 * saved. It only ever warns: the save goes ahead, and the reply carries what
 * it found, each with the guide section that explains the better way
 * (`ha_get_guide file=<guide>`).
 *
 * Rules are a table (RULES), one entry per finding, each with its own test.
 * Several rules port the logic of homeassistant-ai/ha-mcp's
 * src/ha_mcp/tools/best_practice_checker.py (MIT; its regexes for templates
 * that have a native trigger or condition, templated targets and actions,
 * device triggers, the trigger `behavior` rename, and mode with a motion
 * timer) and the idea of best_practice_variables.py (a `variables:` key
 * reading one defined below it). Not ported: its check that flags
 * `wait_template` in favour of `wait_for_trigger`, which the best-practice
 * guide itself lists the other way round ("wait_for_trigger … for a condition
 * that may already hold → wait_template"). The rest is ours: duration
 * spellings, legacy keys, mireds, unknown entities, unused variables and the
 * dashboard rules (the attribute-row one is from the guide's
 * dashboard-cards.md).
 */

export type LintKind = "automation" | "script" | "dashboard";

export interface LintWarning {
	rule: string;
	/** "warning": likely to misbehave; "note": works, but an older or weaker way. */
	level: "warning" | "note";
	/** Where in the config, e.g. `triggers[0].value_template`. */
	at: string;
	message: string;
	/** Guide section that explains it: pass to ha_get_guide as `file`. */
	guide?: string;
}

export interface LintOptions {
	/** Entity ids that exist in the home; without it, the unknown-entity rules are skipped. */
	knownEntities?: ReadonlySet<string>;
}

interface Hit {
	at: string;
	message: string;
}

type Role = "trigger" | "condition" | "action";

interface Visit {
	role: Role;
	node: unknown;
	at: string;
}

interface LintInput {
	kind: LintKind;
	config: Record<string, unknown>;
	visits: Visit[];
	known?: ReadonlySet<string>;
}

export interface LintRule {
	id: string;
	kinds: readonly LintKind[];
	level: "warning" | "note";
	guide?: string;
	check(input: LintInput): Hit[];
}

const BP = "home-assistant-best-practices";
const TRIGGERS_AND_CONDITIONS = `${BP}/references/triggers-and-conditions.md`;
const ACTIONS = `${BP}/references/automation-actions.md`;
const TEMPLATES = `${BP}/references/template-guidelines.md`;
const DEVICES = `${BP}/references/device-control.md`;
const CARDS = `${BP}/references/dashboard-cards.md`;
const DASHBOARDS = `${BP}/references/dashboard-guide.md`;

export const MAX_WARNINGS = 25;

// ---------------------------------------------------------------------------
// Walking a config
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Home Assistant takes a lone item wherever it takes a list. */
function asList(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	return value === undefined || value === null || value === false || value === "" ? [] : [value];
}

/** `key` of an automation in either spelling (`triggers` / `trigger`), with the one used. */
function rootList(config: Obj, plural: string, singular: string): { key: string; items: unknown[] } {
	if (config[plural] !== undefined) return { key: plural, items: asList(config[plural]) };
	return { key: singular, items: asList(config[singular]) };
}

function walkTriggers(items: unknown[], at: string, out: Visit[]): void {
	items.forEach((node, i) => out.push({ role: "trigger", node, at: `${at}[${i}]` }));
}

function walkConditions(items: unknown[], at: string, out: Visit[]): void {
	items.forEach((node, i) => {
		const here = `${at}[${i}]`;
		out.push({ role: "condition", node, at: here });
		if (isObj(node) && node.conditions !== undefined) {
			walkConditions(asList(node.conditions), `${here}.conditions`, out);
		}
	});
}

function walkActions(items: unknown[], at: string, out: Visit[]): void {
	items.forEach((node, i) => {
		const here = `${at}[${i}]`;
		if (!isObj(node)) return;
		// `- condition: …` as a step is a condition; on a service call `condition` is not a step kind.
		if (typeof node.condition === "string" && !("service" in node) && !("action" in node)) {
			out.push({ role: "condition", node, at: here });
			if (node.conditions !== undefined) walkConditions(asList(node.conditions), `${here}.conditions`, out);
			return;
		}
		out.push({ role: "action", node, at: here });
		asList(node.choose).forEach((option, j) => {
			if (!isObj(option)) return;
			walkConditions(asList(option.conditions), `${here}.choose[${j}].conditions`, out);
			walkActions(asList(option.sequence), `${here}.choose[${j}].sequence`, out);
		});
		if (node.if !== undefined) walkConditions(asList(node.if), `${here}.if`, out);
		for (const key of ["then", "else", "default", "sequence", "parallel"]) {
			if (node[key] !== undefined) walkActions(asList(node[key]), `${here}.${key}`, out);
		}
		if (isObj(node.repeat)) {
			walkConditions(asList(node.repeat.while), `${here}.repeat.while`, out);
			walkConditions(asList(node.repeat.until), `${here}.repeat.until`, out);
			walkActions(asList(node.repeat.sequence), `${here}.repeat.sequence`, out);
		}
		if (node.wait_for_trigger !== undefined) {
			walkTriggers(asList(node.wait_for_trigger), `${here}.wait_for_trigger`, out);
		}
	});
}

function visitsOf(kind: LintKind, config: Obj): Visit[] {
	const out: Visit[] = [];
	if (kind === "automation") {
		const triggers = rootList(config, "triggers", "trigger");
		walkTriggers(triggers.items, triggers.key, out);
		const conditions = rootList(config, "conditions", "condition");
		walkConditions(conditions.items, conditions.key, out);
		const actions = rootList(config, "actions", "action");
		walkActions(actions.items, actions.key, out);
	} else if (kind === "script") {
		walkActions(asList(config.sequence), "sequence", out);
	}
	return out;
}

/** Every string in a value, with where it sits. */
function stringsIn(value: unknown, at: string, out: Array<{ at: string; text: string }> = []): Array<{ at: string; text: string }> {
	if (typeof value === "string") out.push({ at, text: value });
	else if (Array.isArray(value)) value.forEach((item, i) => stringsIn(item, `${at}[${i}]`, out));
	else if (isObj(value)) {
		for (const [key, item] of Object.entries(value)) stringsIn(item, at ? `${at}.${key}` : key, out);
	}
	return out;
}

const ANY_TEMPLATE = /\{\{|\{%/;

function isTemplate(value: unknown): value is string {
	return typeof value === "string" && ANY_TEMPLATE.test(value);
}

function triggerKind(node: Obj): string {
	const kind = node.trigger ?? node.platform;
	return typeof kind === "string" ? kind : "";
}

// ---------------------------------------------------------------------------
// Templates where a native trigger or condition exists
// (regexes from ha-mcp's best_practice_checker.py)
// ---------------------------------------------------------------------------

const RE = {
	numeric: /\|\s*(?:float|int)\s*(?:\([^)]*\)\s*)?[><]=?|(?:float|int)\s*\([^)]*\)\s*[><]=?/,
	isState: /\bis_state\s*\(/,
	nowTime: /\bnow\(\)\s*\.\s*(?:hour|minute)\b/,
	weekday: /\bnow\(\)\s*\.\s*(?:weekday|isoweekday)\s*\(|\bnow\(\)\s*\.\s*strftime\s*\(\s*['"]%[Aaw]['"]/,
	sun: /(?:is_state|state_attr|states)\s*\(\s*['"]sun\.sun['"]/,
	stateIn: /states\s*\([^)]+\)\s+in\s+[[(]/,
	directState: /\bstates\.\w+\.\w+\.state\b/,
	duration: new RegExp(
		[
			String.raw`\bnow\(\)\s*-\s*(?:\w+\.)+last_(?:changed|updated)\b`,
			String.raw`\b(?:\w+\.)+last_(?:changed|updated)\b\s*[<>]=?\s*now\(\)\s*-`,
			String.raw`\bnow\(\)\s*[<>]=?\s*(?:\w+\.)+last_(?:changed|updated)\b\s*\+`,
			String.raw`\b(?:\w+\.)+last_(?:changed|updated)\b\s*\+\s*[^<>{}]+?[<>]=?\s*now\(\)`,
			String.raw`\bnow\(\)\.timestamp\(\)\s*-\s*(?:\w+\.)+last_(?:changed|updated)\.timestamp\(\)`,
			String.raw`\bas_timestamp\(\s*now\(\)\s*\)\s*-\s*as_timestamp\([^)]*\.last_(?:changed|updated)\b`,
			String.raw`\bas_timestamp\(\s*now\(\)\s*\)\s*-\s*(?:\w+\.)+last_(?:changed|updated)\b\s*\|\s*as_timestamp\b`
		].join("|")
	),
	motion: /binary_sensor\.\w*motion/i,
	thisRef: /\bthis\s*\.\s*\w+/
};

type Position = "condition" | "trigger";

interface LogicTemplate {
	at: string;
	text: string;
	position: Position;
	/** A numeric_state trigger's value_template: only the duration check applies there. */
	durationOnly: boolean;
}

/** Templates in places where Home Assistant decides something: conditions and template triggers. */
function logicTemplates(visits: Visit[]): LogicTemplate[] {
	const out: LogicTemplate[] = [];
	for (const visit of visits) {
		if (visit.role === "condition") {
			if (isTemplate(visit.node)) {
				out.push({ at: visit.at, text: visit.node, position: "condition", durationOnly: false });
			} else if (isObj(visit.node) && isTemplate(visit.node.value_template)) {
				out.push({ at: `${visit.at}.value_template`, text: visit.node.value_template, position: "condition", durationOnly: false });
			}
		} else if (visit.role === "trigger" && isObj(visit.node) && isTemplate(visit.node.value_template)) {
			const kind = triggerKind(visit.node);
			if (kind === "template" || kind === "numeric_state") {
				out.push({
					at: `${visit.at}.value_template`,
					text: visit.node.value_template,
					position: "trigger",
					durationOnly: kind === "numeric_state"
				});
			}
		}
	}
	return out;
}

interface TemplatePattern {
	id: string;
	guide: string;
	fires(text: string): boolean;
	message(position: Position): string;
	/** Applies to a numeric_state trigger's value_template too. */
	numericStateTrigger?: boolean;
}

const TEMPLATE_PATTERNS: readonly TemplatePattern[] = [
	{
		id: "template-numeric-comparison",
		guide: `${TRIGGERS_AND_CONDITIONS}#numeric-state-condition`,
		// Duration maths compares numbers too, but its native form is `for:`.
		fires: (t) => RE.numeric.test(t) && !RE.duration.test(t),
		message: (p) =>
			`A template compares a number. Use a native \`numeric_state\` ${p} (entity_id, above/below): it is ` +
			"checked when saved, and treats unavailable as false instead of failing."
	},
	{
		id: "template-sun",
		guide: `${TRIGGERS_AND_CONDITIONS}#sun-condition`,
		fires: (t) => RE.sun.test(t),
		message: (p) =>
			`A template reads sun.sun. Use a native \`sun\` ${p} (after: sunset, before: sunrise). ` +
			"For all night long, put two under `condition: or`: after sunset, before sunrise."
	},
	{
		id: "template-is-state",
		guide: `${TRIGGERS_AND_CONDITIONS}#state-condition`,
		fires: (t) => RE.isState.test(t) && !RE.sun.test(t),
		message: (p) =>
			`A template uses is_state(). Use a native \`state\` ${p} (entity_id, ${p === "trigger" ? "to" : "state"}: 'on'); ` +
			"several of them go under `condition: and` / `or`."
	},
	{
		id: "template-time-of-day",
		guide: `${TRIGGERS_AND_CONDITIONS}#time-condition`,
		fires: (t) => RE.nowTime.test(t),
		message: (p) =>
			`A template reads now().hour or now().minute. Use a native \`time\` ${p} ` +
			`(${p === "trigger" ? "at: '07:30:00'" : "after: '09:00:00', before: '17:00:00'"}).`
	},
	{
		id: "template-weekday",
		guide: `${TRIGGERS_AND_CONDITIONS}#time-condition`,
		fires: (t) => RE.weekday.test(t),
		message: () => "A template works out the day of the week. Use a native `time` condition with `weekday: [mon, tue, …]`."
	},
	{
		id: "template-state-in-list",
		guide: `${TRIGGERS_AND_CONDITIONS}#state-condition`,
		fires: (t) => RE.stateIn.test(t),
		message: (p) => `A template checks states(…) in a list. A native \`state\` ${p} takes a list of states.`
	},
	{
		id: "template-direct-state",
		guide: `${TEMPLATES}#safe-state-access`,
		fires: (t) => RE.directState.test(t),
		message: () =>
			"A template reads states.<domain>.<name>.state, which gives nothing useful while the entity is missing or " +
			"not loaded yet. Use states('<domain>.<name>'), which says 'unknown' instead."
	},
	{
		id: "template-duration",
		guide: `${TRIGGERS_AND_CONDITIONS}#state-trigger`,
		fires: (t) => RE.duration.test(t),
		message: () =>
			"A template works out how long since last_changed. Use `for:` on a `state` trigger or condition " +
			"(e.g. to: 'off', for: {minutes: 5}): it waits on events instead of re-rendering on every change.",
		numericStateTrigger: true
	}
];

function firingPatterns(template: LogicTemplate): TemplatePattern[] {
	return TEMPLATE_PATTERNS.filter(
		(pattern) => (!template.durationOnly || pattern.numericStateTrigger) && pattern.fires(template.text)
	);
}

function templateRule(pattern: TemplatePattern): LintRule {
	return {
		id: pattern.id,
		kinds: ["automation", "script"],
		level: "warning",
		guide: pattern.guide,
		check: ({ visits }) =>
			logicTemplates(visits)
				.filter((template) => firingPatterns(template).includes(pattern))
				.map((template) => ({ at: template.at, message: pattern.message(template.position) }))
	};
}

// ---------------------------------------------------------------------------
// Durations, modes, variables
// ---------------------------------------------------------------------------

const WAIT_KEYS = ["delay", "wait_for_trigger", "wait_template"];

function hasWait(visits: Visit[]): boolean {
	return visits.some((visit) => {
		const node = visit.node;
		return visit.role === "action" && isObj(node) && WAIT_KEYS.some((key) => key in node);
	});
}

function hasMotionTrigger(config: Obj): boolean {
	return rootList(config, "triggers", "trigger").items.some((trigger) => {
		if (!isObj(trigger)) return false;
		const target = isObj(trigger.target) ? trigger.target.entity_id : undefined;
		const ids = [...asList(trigger.entity_id), ...asList(target)];
		return ids.some((id) => typeof id === "string" && RE.motion.test(id)) || /^motion\./.test(triggerKind(trigger));
	});
}

/** The duration values in a config: `for` on triggers and conditions, `delay` and `timeout` on steps. */
function durations(visits: Visit[]): Array<{ at: string; value: unknown }> {
	const out: Array<{ at: string; value: unknown }> = [];
	for (const visit of visits) {
		if (!isObj(visit.node)) continue;
		const keys = visit.role === "action" ? ["delay", "timeout"] : ["for"];
		for (const key of keys) {
			if (visit.node[key] !== undefined) out.push({ at: `${visit.at}.${key}`, value: visit.node[key] });
		}
		if (visit.role === "trigger" && isObj(visit.node.options) && visit.node.options.for !== undefined) {
			out.push({ at: `${visit.at}.options.for`, value: visit.node.options.for });
		}
	}
	return out;
}

function hoursMinutes(value: string): string | undefined {
	const match = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(value);
	if (!match) return undefined;
	const hours = Number(match[1]);
	const minutes = Number(match[2]);
	const bits = [hours ? `${hours} hour${hours === 1 ? "" : "s"}` : "", minutes ? `${minutes} minute${minutes === 1 ? "" : "s"}` : ""];
	return bits.filter(Boolean).join(" ") || "nothing";
}

interface VariablesBlock {
	at: string;
	block: Obj;
}

function variableBlocks(kind: LintKind, config: Obj, visits: Visit[]): VariablesBlock[] {
	const out: VariablesBlock[] = [];
	const roots = kind === "automation" ? ["variables", "trigger_variables"] : ["variables"];
	for (const key of roots) {
		if (isObj(config[key])) out.push({ at: key, block: config[key] as Obj });
	}
	for (const visit of visits) {
		if (visit.role === "action" && isObj(visit.node) && isObj(visit.node.variables)) {
			out.push({ at: `${visit.at}.variables`, block: visit.node.variables as Obj });
		}
	}
	return out;
}

/** The code inside a template's {{ }} and {% %}, with string literals and `.attribute` reads taken out. */
function templateCode(text: string): string {
	const spans = text.match(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g) ?? [];
	return spans
		.join(" ")
		.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''")
		.replace(/\.\s*[A-Za-z_]\w*/g, "");
}

function reads(code: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\w.])${escaped}\\b(?!\\s*=[^=])`).test(code);
}

// ---------------------------------------------------------------------------
// Entity ids
// ---------------------------------------------------------------------------

const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const SCRIPT_SERVICES = new Set(["turn_on", "turn_off", "toggle", "reload"]);

function literalIds(value: unknown, at: string, out: Array<{ at: string; id: string }>): void {
	asList(value).forEach((item, i) => {
		if (typeof item !== "string") return;
		const id = item.trim();
		if (ENTITY_ID.test(id)) out.push({ at: Array.isArray(value) ? `${at}[${i}]` : at, id });
	});
}

/** Literal entity ids an automation or script names, with where. Templates are not guessed at. */
function automationEntityIds(visits: Visit[]): Array<{ at: string; id: string }> {
	const out: Array<{ at: string; id: string }> = [];
	for (const visit of visits) {
		if (!isObj(visit.node)) continue;
		const node = visit.node;
		literalIds(node.entity_id, `${visit.at}.entity_id`, out);
		if (isObj(node.target)) literalIds(node.target.entity_id, `${visit.at}.target.entity_id`, out);
		if (visit.role === "action") {
			for (const key of ["data", "service_data"]) {
				if (isObj(node[key])) literalIds((node[key] as Obj).entity_id, `${visit.at}.${key}.entity_id`, out);
			}
			literalIds(node.scene, `${visit.at}.scene`, out);
			// `action: script.morning` runs the script entity script.morning.
			const service = node.action ?? node.service;
			if (typeof service === "string" && service.startsWith("script.")) {
				const name = service.slice("script.".length);
				if (!SCRIPT_SERVICES.has(name)) literalIds(service, `${visit.at}.${"action" in node ? "action" : "service"}`, out);
			}
		}
	}
	return out;
}

/** Literal entity ids a dashboard names (`entity`, `entities`, `entity_id`), with where. */
function dashboardEntityIds(value: unknown, at: string, out: Array<{ at: string; id: string }> = []): Array<{ at: string; id: string }> {
	if (Array.isArray(value)) {
		value.forEach((item, i) => dashboardEntityIds(item, `${at}[${i}]`, out));
	} else if (isObj(value)) {
		for (const [key, item] of Object.entries(value)) {
			const here = at ? `${at}.${key}` : key;
			if (key === "entity" || key === "entity_id") literalIds(item, here, out);
			else if (key === "entities" && Array.isArray(item)) {
				item.forEach((row, i) => {
					if (typeof row === "string") literalIds(row, `${here}[${i}]`, out);
					else dashboardEntityIds(row, `${here}[${i}]`, out);
				});
			} else dashboardEntityIds(item, here, out);
		}
	}
	return out;
}

/** The entity ids `lintConfig` would check, so a caller reads the home's states only when there are some. */
export function entityIdsIn(kind: LintKind, config: Record<string, unknown>): string[] {
	const found = kind === "dashboard" ? dashboardEntityIds(config, "") : automationEntityIds(visitsOf(kind, config));
	return [...new Set(found.map((entry) => entry.id))];
}

function unknownEntityHits(found: Array<{ at: string; id: string }>, known: ReadonlySet<string> | undefined): Hit[] {
	if (!known) return [];
	const seen = new Set<string>();
	const hits: Hit[] = [];
	for (const { at, id } of found) {
		if (known.has(id) || seen.has(id)) continue;
		seen.add(id);
		hits.push({
			at,
			message:
				`${id} is not an entity in this home right now (a typo, renamed, removed or disabled). ` +
				"Check it with ha_list_entities."
		});
	}
	return hits;
}

/** Each card-like object with the `type` it sits under, for the dashboard rules. */
function typedObjects(value: unknown, at: string, type: string, out: Array<{ at: string; node: Obj; type: string }> = []) {
	if (Array.isArray(value)) value.forEach((item, i) => typedObjects(item, `${at}[${i}]`, type, out));
	else if (isObj(value)) {
		const own = typeof value.type === "string" ? value.type : type;
		out.push({ at, node: value, type: own });
		for (const [key, item] of Object.entries(value)) typedObjects(item, at ? `${at}.${key}` : key, own, out);
	}
	return out;
}

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

export const RULES: readonly LintRule[] = [
	...TEMPLATE_PATTERNS.map(templateRule),
	{
		id: "template-in-logic",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${TEMPLATES}#when-to-avoid-templates`,
		check: ({ visits }) =>
			logicTemplates(visits)
				.filter((template) => !template.durationOnly && firingPatterns(template).length === 0)
				.map((template) => ({
					at: template.at,
					message:
						`A template decides this ${template.position}. If a native one fits (state, numeric_state, time, sun, ` +
						"zone, or a purpose-specific one such as motion.detected), use that: templates fail silently and are " +
						"not checked when saved."
				}))
	},
	{
		id: "templated-action",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${ACTIONS}#ifthen-vs-choose`,
		check: ({ visits }) =>
			visits.flatMap((visit) => {
				if (visit.role !== "action" || !isObj(visit.node)) return [];
				const node = visit.node;
				const key = "service_template" in node ? "service_template" : ["action", "service"].find((k) => isTemplate(node[k]));
				return key
					? [
							{
								at: `${visit.at}.${key}`,
								message:
									"The action to call is worked out by a template. Use `choose` or `if`/`then` with each action " +
									"written out: those are checked when saved, a templated name only fails when it runs."
							}
						]
					: [];
			})
	},
	{
		id: "templated-target",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${DEVICES}#template-in-targets`,
		check: ({ visits }) =>
			visits.flatMap((visit) => {
				if (visit.role !== "action" || !isObj(visit.node) || !isObj(visit.node.target)) return [];
				const target = visit.node.target;
				return ["entity_id", "device_id", "area_id", "floor_id", "label_id"].flatMap((field) =>
					asList(target[field])
						.filter(isTemplate)
						.map((text) => ({
							at: `${visit.at}.target.${field}`,
							message: RE.thisRef.test(text)
								? `target.${field} is a this.* template: write the value itself, it is known when you save.`
								: `target.${field} is a template. Name the targets, or use \`choose\` to pick between named ` +
									"targets: a template that resolves to nothing fails silently."
						}))
				);
			})
	},
	{
		id: "device-trigger",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${DEVICES}#entity-id-vs-device-id`,
		check: ({ visits }) =>
			visits
				.filter((visit) => visit.role === "trigger" && isObj(visit.node) && triggerKind(visit.node) === "device")
				.map((visit) => ({
					at: visit.at,
					message:
						"A device trigger names the device by device_id, which changes when the device is replaced or re-added. " +
						"Prefer a state, event or purpose-specific trigger on its entity (Zigbee2MQTT's own device triggers are the exception)."
				}))
	},
	{
		id: "trigger-behavior-renamed",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${TRIGGERS_AND_CONDITIONS}#purpose-specific-triggers--conditions-default-since-20267`,
		check: ({ visits }) =>
			visits.flatMap((visit) => {
				if (visit.role !== "trigger" || !isObj(visit.node) || !isObj(visit.node.options)) return [];
				const behavior = visit.node.options.behavior;
				const renamed: Record<string, string> = { any: "each", last: "all" };
				return typeof behavior === "string" && renamed[behavior]
					? [
							{
								at: `${visit.at}.options.behavior`,
								message:
									`Trigger behavior '${behavior}' is now '${renamed[behavior]}'. The old value still loads but raises ` +
									"a repair and will be removed (conditions keep any/all)."
							}
						]
					: [];
			})
	},
	{
		id: "mode-default-with-wait",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${ACTIONS}#automation-modes`,
		check: ({ kind, config, visits }) =>
			config.mode === undefined && hasWait(visits)
				? [
						{
							at: "mode",
							message:
								`This ${kind} waits (delay or wait) but sets no mode, so it runs in mode single: if it is started ` +
								"again while waiting, that run is dropped with a warning in the log. Say which you mean: restart " +
								"(start the wait again, e.g. a motion light), queued, parallel, or single."
						}
					]
				: []
	},
	{
		id: "mode-single-motion-timer",
		kinds: ["automation"],
		level: "warning",
		guide: `${ACTIONS}#restart`,
		check: ({ config, visits }) =>
			config.mode === "single" && hasMotionTrigger(config) && hasWait(visits)
				? [
						{
							at: "mode",
							message:
								"A motion trigger with a delay or wait in mode single: new motion during the wait is ignored, so " +
								"the lights go off on the first timer. Use mode: restart so new motion starts the timer again."
						}
					]
				: []
	},
	{
		id: "duration-hours-minutes",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${TRIGGERS_AND_CONDITIONS}#state-trigger`,
		check: ({ visits }) =>
			durations(visits).flatMap(({ at, value }) => {
				if (typeof value !== "string") return [];
				const reading = hoursMinutes(value);
				return reading
					? [
							{
								at,
								message:
									`'${value.trim()}' is read as hours:minutes, so it means ${reading}. If you meant minutes and ` +
									"seconds, write '00:MM:SS' or {minutes: …, seconds: …}."
							}
						]
					: [];
			})
	},
	{
		id: "duration-bare-number",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${TRIGGERS_AND_CONDITIONS}#state-trigger`,
		check: ({ visits }) =>
			durations(visits).flatMap(({ at, value }) =>
				typeof value === "number" && value >= 86_400
					? [
							{
								at,
								message:
									`A bare number is seconds: ${value} is ${(value / 3600).toFixed(1)} hours. If you meant milliseconds ` +
									"or minutes, write {milliseconds: …} or {minutes: …}."
							}
						]
					: []
			)
	},
	{
		id: "light-color-temp-mireds",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${DEVICES}#lights`,
		check: ({ visits }) =>
			visits.flatMap((visit) => {
				if (visit.role !== "action" || !isObj(visit.node)) return [];
				const data = [visit.node.data, visit.node.service_data].find((d) => isObj(d) && "color_temp" in d) as Obj | undefined;
				if (!data) return [];
				const mireds = data.color_temp;
				const kelvin = typeof mireds === "number" && mireds > 0 ? ` (${mireds} mireds is ${Math.round(1_000_000 / mireds)} K)` : "";
				return [
					{
						at: `${visit.at}.data.color_temp`,
						message:
							`color_temp is in mireds and was removed from light actions: use color_temp_kelvin, which is ` +
							`1,000,000 ÷ mireds${kelvin}.`
					}
				];
			})
	},
	{
		id: "unknown-entity",
		kinds: ["automation", "script"],
		level: "warning",
		check: ({ visits, known }) => unknownEntityHits(automationEntityIds(visits), known)
	},
	{
		id: "unused-variable",
		kinds: ["automation", "script"],
		level: "note",
		guide: `${ACTIONS}#variables`,
		check: ({ kind, config, visits }) => {
			const all = stringsIn(config, "");
			return variableBlocks(kind, config, visits).flatMap(({ at, block }) =>
				Object.keys(block)
					.filter((name) => {
						const own = `${at}.${name}`;
						return !all.some(
							(entry) => entry.at !== own && !entry.at.startsWith(`${own}.`) && !entry.at.startsWith(`${own}[`) &&
								reads(templateCode(entry.text), name)
						);
					})
					.map((name) => ({ at: `${at}.${name}`, message: `Variable '${name}' is never read by a template here.` }))
			);
		}
	},
	{
		id: "variable-read-before-defined",
		kinds: ["automation", "script"],
		level: "warning",
		guide: `${ACTIONS}#keys-render-in-order-one-at-a-time`,
		check: ({ kind, config, visits }) =>
			variableBlocks(kind, config, visits).flatMap(({ at, block }) => {
				const names = Object.keys(block);
				return names.flatMap((name, i) => {
					const code = stringsIn(block[name], "").map((entry) => templateCode(entry.text)).join(" ");
					const later = names.slice(i + 1).filter((other) => other !== name && reads(code, other));
					return later.length > 0
						? [
								{
									at: `${at}.${name}`,
									message:
										`'${name}' reads ${later.map((n) => `'${n}'`).join(", ")}, defined below it. Home Assistant ` +
										"renders variables one at a time in order, so that is undefined here: move it above."
								}
							]
						: [];
				});
			})
	},
	{
		id: "legacy-service-key",
		kinds: ["automation", "script"],
		level: "note",
		check: ({ visits }) => {
			const old = visits.filter((v) => v.role === "action" && isObj(v.node) && "service" in v.node && !("action" in v.node));
			return old.length > 0
				? [
						{
							at: old[0]?.at ?? "",
							message: `${old.length} step${old.length === 1 ? "" : "s"} use${old.length === 1 ? "s" : ""} 'service:'; since 2024.8 it is 'action:'.`
						}
					]
				: [];
		}
	},
	{
		id: "legacy-platform-key",
		kinds: ["automation", "script"],
		level: "note",
		check: ({ visits }) => {
			const old = visits.filter((v) => v.role === "trigger" && isObj(v.node) && "platform" in v.node && !("trigger" in v.node));
			return old.length > 0
				? [
						{
							at: old[0]?.at ?? "",
							message: `${old.length} trigger${old.length === 1 ? "" : "s"} use${old.length === 1 ? "s" : ""} 'platform:'; since 2024.10 it is 'trigger:'.`
						}
					]
				: [];
		}
	},
	{
		id: "legacy-root-keys",
		kinds: ["automation"],
		level: "note",
		check: ({ config }) => {
			const old = ["trigger", "condition", "action"].filter((key) => key in config && !(`${key}s` in config));
			return old.length > 0
				? [
						{
							at: old[0] ?? "",
							message: `Top-level ${old.map((k) => `'${k}'`).join(", ")}: since 2024.10 they are ${old.map((k) => `'${k}s'`).join(", ")}.`
						}
					]
				: [];
		}
	},
	{
		id: "dashboard-unknown-entity",
		kinds: ["dashboard"],
		level: "warning",
		check: ({ config, known }) => unknownEntityHits(dashboardEntityIds(config, ""), known)
	},
	{
		id: "dashboard-attribute-row",
		kinds: ["dashboard"],
		level: "warning",
		guide: `${CARDS}#entities-card-attribute-rows-need-type-attribute`,
		check: ({ config }) =>
			typedObjects(config, "", "")
				.filter(({ node }) => node.type === "entities" && Array.isArray(node.entities))
				.flatMap(({ at, node }) =>
					(node.entities as unknown[]).flatMap((row, i) =>
						isObj(row) && "attribute" in row && row.type !== "attribute"
							? [
									{
										at: `${at ? `${at}.` : ""}entities[${i}]`,
										message:
											"An entities-card row with attribute: but no type: attribute shows the entity's state, not the " +
											"attribute. Add type: attribute."
									}
								]
							: []
					)
				)
	},
	{
		id: "dashboard-template-in-card",
		kinds: ["dashboard"],
		level: "warning",
		guide: `${DASHBOARDS}#markdown-card`,
		check: ({ config }) =>
			typedObjects(config, "", "").flatMap(({ at, node, type }) => {
				if (type === "markdown" || type.startsWith("custom:")) return [];
				return Object.entries(node)
					.filter(([, value]) => isTemplate(value))
					.map(([key]) => ({
						at: at ? `${at}.${key}` : key,
						message:
							`A template in a '${type || "view"}' card's ${key}. Built-in cards show it as written; only the ` +
							"markdown card renders templates."
					}));
			})
	},
	{
		id: "dashboard-empty",
		kinds: ["dashboard"],
		level: "warning",
		guide: `${DASHBOARDS}#dashboard-structure`,
		check: ({ config }) =>
			config.views === undefined && config.strategy === undefined
				? [{ at: "views", message: "No views and no strategy: this saves an empty dashboard." }]
				: []
	}
];

/**
 * Lints a config the way it was written (either spelling of the keys).
 * Never throws on odd input: a shape it does not know is skipped.
 */
export function lintConfig(kind: LintKind, config: Record<string, unknown>, options: LintOptions = {}): LintWarning[] {
	if (!isObj(config) || "use_blueprint" in config) return [];
	const input: LintInput = { kind, config, visits: visitsOf(kind, config), known: options.knownEntities };
	const out: LintWarning[] = [];
	for (const rule of RULES) {
		if (!rule.kinds.includes(kind)) continue;
		let hits: Hit[];
		try {
			hits = rule.check(input);
		} catch {
			continue;
		}
		for (const hit of hits) {
			out.push({ rule: rule.id, level: rule.level, at: hit.at, message: hit.message, ...(rule.guide ? { guide: rule.guide } : {}) });
		}
	}
	const seen = new Set<string>();
	return out.filter((w) => {
		const key = `${w.rule}|${w.at}|${w.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
