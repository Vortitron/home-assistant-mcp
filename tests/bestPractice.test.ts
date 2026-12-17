import { describe, expect, it } from "vitest";
import { lintConfig, RULES, type LintKind } from "../src/guidance/bestPractice.js";
import { lookupGuide } from "../src/guidance/guides.js";

interface Case {
	kind: LintKind;
	fires: Record<string, unknown>;
	quiet: Record<string, unknown>;
	known?: string[];
}

const cond = (value_template: string) => ({
	triggers: [{ trigger: "state", entity_id: "light.a" }],
	conditions: [{ condition: "template", value_template }],
	actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }],
	mode: "single"
});

const actions = (...steps: unknown[]) => ({
	triggers: [{ trigger: "state", entity_id: "light.a" }],
	actions: steps,
	mode: "single"
});

const trig = (trigger: Record<string, unknown>) => ({
	triggers: [trigger],
	actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }],
	mode: "single"
});

/** One config that should set the rule off, and a near one that should not. */
const CASES: Record<string, Case> = {
	"template-numeric-comparison": {
		kind: "automation",
		fires: cond("{{ states('sensor.t') | float > 25 }}"),
		quiet: { ...cond(""), conditions: [{ condition: "numeric_state", entity_id: "sensor.t", above: 25 }] }
	},
	"template-sun": {
		kind: "automation",
		fires: cond("{{ is_state('sun.sun', 'below_horizon') }}"),
		quiet: { ...cond(""), conditions: [{ condition: "sun", after: "sunset" }] }
	},
	"template-is-state": {
		kind: "automation",
		fires: cond("{{ is_state('light.a', 'on') }}"),
		// sun.sun is the sun rule's, not this one's.
		quiet: cond("{{ is_state('sun.sun', 'below_horizon') }}")
	},
	"template-time-of-day": {
		kind: "automation",
		fires: cond("{{ now().hour >= 9 }}"),
		quiet: { ...cond(""), conditions: [{ condition: "time", after: "09:00:00" }] }
	},
	"template-weekday": {
		kind: "automation",
		fires: cond("{{ now().weekday() < 5 }}"),
		quiet: { ...cond(""), conditions: [{ condition: "time", weekday: ["mon", "tue"] }] }
	},
	"template-state-in-list": {
		kind: "automation",
		fires: cond("{{ states('climate.x') in ['heat', 'cool'] }}"),
		quiet: { ...cond(""), conditions: [{ condition: "state", entity_id: "climate.x", state: ["heat", "cool"] }] }
	},
	"template-direct-state": {
		kind: "automation",
		fires: cond("{{ states.sensor.t.state == 'on' }}"),
		quiet: cond("{{ states('sensor.t') == states('sensor.u') }}")
	},
	"template-duration": {
		kind: "automation",
		fires: trig({ trigger: "template", value_template: "{{ (now() - states.binary_sensor.m.last_changed).seconds > 300 }}" }),
		quiet: trig({ trigger: "state", entity_id: "binary_sensor.m", to: "off", for: { minutes: 5 } })
	},
	"template-in-logic": {
		kind: "automation",
		fires: cond("{{ states('sensor.a') == states('sensor.b') }}"),
		// The same template as action data is a legitimate place for one.
		quiet: actions({ action: "notify.notify", data: { message: "{{ states('sensor.a') == states('sensor.b') }}" } })
	},
	"templated-action": {
		kind: "automation",
		fires: actions({ action: "{{ 'light.turn_on' if x else 'light.turn_off' }}", target: { entity_id: "light.a" } }),
		quiet: actions({ action: "light.turn_on", target: { entity_id: "light.a" } })
	},
	"templated-target": {
		kind: "automation",
		fires: actions({ action: "light.turn_on", target: { entity_id: "{{ trigger.entity_id }}" } }),
		quiet: actions({ action: "light.turn_on", target: { entity_id: "light.a" } })
	},
	"device-trigger": {
		kind: "automation",
		fires: trig({ trigger: "device", device_id: "abc123", domain: "zha", type: "remote_button_short_press" }),
		quiet: trig({ trigger: "state", entity_id: "event.remote" })
	},
	"trigger-behavior-renamed": {
		kind: "automation",
		fires: trig({ trigger: "motion.detected", target: { area_id: "hall" }, options: { behavior: "any" } }),
		quiet: trig({ trigger: "motion.detected", target: { area_id: "hall" }, options: { behavior: "each" } })
	},
	"mode-default-with-wait": {
		kind: "automation",
		fires: { triggers: [{ trigger: "state", entity_id: "light.a" }], actions: [{ delay: { minutes: 2 } }] },
		quiet: { triggers: [{ trigger: "state", entity_id: "light.a" }], actions: [{ delay: { minutes: 2 } }], mode: "restart" }
	},
	"mode-single-motion-timer": {
		kind: "automation",
		fires: {
			triggers: [{ trigger: "state", entity_id: "binary_sensor.hall_motion", to: "on" }],
			actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }, { delay: { minutes: 2 } }],
			mode: "single"
		},
		quiet: {
			triggers: [{ trigger: "state", entity_id: "binary_sensor.hall_motion", to: "on" }],
			actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }, { delay: { minutes: 2 } }],
			mode: "restart"
		}
	},
	"duration-hours-minutes": {
		kind: "automation",
		fires: trig({ trigger: "state", entity_id: "binary_sensor.m", to: "off", for: "05:00" }),
		quiet: trig({ trigger: "state", entity_id: "binary_sensor.m", to: "off", for: "00:05:00" })
	},
	"duration-bare-number": {
		kind: "script",
		fires: { sequence: [{ delay: 300000 }], mode: "single" },
		quiet: { sequence: [{ delay: 300 }], mode: "single" }
	},
	"light-color-temp-mireds": {
		kind: "script",
		fires: { sequence: [{ action: "light.turn_on", target: { entity_id: "light.a" }, data: { color_temp: 370 } }] },
		quiet: { sequence: [{ action: "light.turn_on", target: { entity_id: "light.a" }, data: { color_temp_kelvin: 2700 } }] }
	},
	"unknown-entity": {
		kind: "automation",
		fires: actions({ action: "light.turn_on", target: { entity_id: ["light.a", "light.missing"] } }),
		quiet: actions({ action: "light.turn_on", target: { entity_id: "light.a" } }),
		known: ["light.a"]
	},
	"unused-variable": {
		kind: "automation",
		fires: { ...actions({ action: "notify.notify", data: { message: "{{ room }}" } }), variables: { room: "hall", spare: 2 } },
		quiet: { ...actions({ action: "notify.notify", data: { message: "{{ room }} {{ spare }}" } }), variables: { room: "hall", spare: 2 } }
	},
	"variable-read-before-defined": {
		kind: "script",
		fires: { sequence: [{ variables: { total: "{{ base + 1 }}", base: 2 } }] },
		quiet: { sequence: [{ variables: { base: 2, total: "{{ base + 1 }}" } }] }
	},
	"legacy-service-key": {
		kind: "script",
		fires: { sequence: [{ service: "light.turn_on", target: { entity_id: "light.a" } }] },
		quiet: { sequence: [{ action: "light.turn_on", target: { entity_id: "light.a" } }] }
	},
	"legacy-platform-key": {
		kind: "automation",
		fires: trig({ platform: "state", entity_id: "light.a" }),
		quiet: trig({ trigger: "state", entity_id: "light.a" })
	},
	"legacy-root-keys": {
		kind: "automation",
		fires: { trigger: [{ trigger: "state", entity_id: "light.a" }], action: [{ action: "light.turn_on" }], mode: "single" },
		quiet: { triggers: [{ trigger: "state", entity_id: "light.a" }], actions: [{ action: "light.turn_on" }], mode: "single" }
	},
	"dashboard-unknown-entity": {
		kind: "dashboard",
		fires: { views: [{ cards: [{ type: "tile", entity: "light.missing" }] }] },
		quiet: { views: [{ cards: [{ type: "tile", entity: "light.a" }] }] },
		known: ["light.a"]
	},
	"dashboard-attribute-row": {
		kind: "dashboard",
		fires: { views: [{ cards: [{ type: "entities", entities: [{ entity: "climate.x", attribute: "current_temperature" }] }] }] },
		quiet: {
			views: [
				{ cards: [{ type: "entities", entities: [{ type: "attribute", entity: "climate.x", attribute: "current_temperature" }] }] }
			]
		}
	},
	"dashboard-template-in-card": {
		kind: "dashboard",
		fires: { views: [{ cards: [{ type: "tile", entity: "light.a", name: "{{ states('sensor.t') }}" }] }] },
		quiet: { views: [{ cards: [{ type: "markdown", content: "It is {{ states('sensor.t') }}" }] }] }
	},
	"dashboard-empty": {
		kind: "dashboard",
		fires: { title: "Nothing" },
		quiet: { title: "Home", views: [] }
	}
};

function ruleIds(kind: LintKind, config: Record<string, unknown>, known?: string[]): string[] {
	return lintConfig(kind, config, known ? { knownEntities: new Set(known) } : {}).map((w) => w.rule);
}

describe("best-practice rules", () => {
	it("has a firing and a quiet case for every rule", () => {
		expect(Object.keys(CASES).sort()).toEqual(RULES.map((rule) => rule.id).sort());
	});

	for (const [id, testCase] of Object.entries(CASES)) {
		it(`${id}: fires on the bad shape`, () => {
			expect(ruleIds(testCase.kind, testCase.fires, testCase.known)).toContain(id);
		});
		it(`${id}: stays quiet on the good one`, () => {
			expect(ruleIds(testCase.kind, testCase.quiet, testCase.known)).not.toContain(id);
		});
	}

	it("points every rule's guide at a section that exists", () => {
		for (const rule of RULES) {
			if (!rule.guide) continue;
			const found = lookupGuide(undefined, rule.guide);
			expect(found.ok, `${rule.id}: ${rule.guide} ${found.ok ? "" : found.message}`).toBe(true);
		}
	});
});

describe("best-practice check behaviour", () => {
	it("gives each warning its rule, level, place, message and guide", () => {
		const [warning] = lintConfig("automation", cond("{{ states('sensor.t') | float > 25 }}"));
		expect(warning).toMatchObject({
			rule: "template-numeric-comparison",
			level: "warning",
			at: "conditions[0].value_template",
			guide: "home-assistant-best-practices/references/triggers-and-conditions.md#numeric-state-condition"
		});
	});

	it("does not also call duration maths a numeric comparison", () => {
		const ids = ruleIds("automation", cond("{{ (now() - states.light.a.last_changed).total_seconds() | int > 300 }}"));
		expect(ids).toContain("template-duration");
		expect(ids).not.toContain("template-numeric-comparison");
		expect(ids).not.toContain("template-in-logic");
	});

	it("only checks a numeric_state trigger's value_template for duration maths", () => {
		const ids = ruleIds("automation", trig({ trigger: "numeric_state", entity_id: "sensor.t", value_template: "{{ state.state | float * 2 }}", above: 3 }));
		expect(ids).not.toContain("template-in-logic");
		expect(ids).not.toContain("template-numeric-comparison");
	});

	it("walks nested steps: choose, if, repeat, parallel, condition steps and wait triggers", () => {
		const config = {
			sequence: [
				{
					choose: [
						{
							conditions: [{ condition: "template", value_template: "{{ is_state('light.a', 'on') }}" }],
							sequence: [{ if: ["{{ now().hour > 20 }}"], then: [{ parallel: [{ action: "{{ x }}" }] }] }]
						}
					]
				},
				{ repeat: { until: [{ condition: "template", value_template: "{{ now().weekday() == 0 }}" }], sequence: [{ delay: "02:00" }] } },
				{ condition: "template", value_template: "{{ states.sensor.t.state }}" },
				{ wait_for_trigger: [{ trigger: "device", device_id: "d1" }], mode: "single" }
			],
			mode: "queued"
		};
		const warnings = lintConfig("script", config);
		const byRule = Object.fromEntries(warnings.map((w) => [w.rule, w.at]));
		expect(byRule["template-is-state"]).toBe("sequence[0].choose[0].conditions[0].value_template");
		expect(byRule["template-time-of-day"]).toBe("sequence[0].choose[0].sequence[0].if[0]");
		expect(byRule["templated-action"]).toBe("sequence[0].choose[0].sequence[0].then[0].parallel[0].action");
		expect(byRule["template-weekday"]).toBe("sequence[1].repeat.until[0].value_template");
		expect(byRule["duration-hours-minutes"]).toBe("sequence[1].repeat.sequence[0].delay");
		expect(byRule["template-direct-state"]).toBe("sequence[2].value_template");
		expect(byRule["device-trigger"]).toBe("sequence[3].wait_for_trigger[0]");
	});

	it("skips the unknown-entity check when the home's entities are not known", () => {
		const config = actions({ action: "light.turn_on", target: { entity_id: "light.missing" } });
		expect(ruleIds("automation", config)).not.toContain("unknown-entity");
	});

	it("knows `action: script.x` runs the entity script.x", () => {
		const warnings = lintConfig("automation", actions({ action: "script.morning" }, { action: "script.turn_on", target: { entity_id: "script.night" } }), {
			knownEntities: new Set(["light.a", "script.night"])
		});
		expect(warnings.filter((w) => w.rule === "unknown-entity").map((w) => w.at)).toEqual(["actions[0].action"]);
	});

	it("says what '05:00' means", () => {
		const [warning] = lintConfig("automation", trig({ trigger: "state", entity_id: "light.a", for: "05:00" })).filter(
			(w) => w.rule === "duration-hours-minutes"
		);
		expect(warning?.message).toContain("5 hours");
	});

	it("leaves a blueprint automation alone, and survives odd shapes", () => {
		expect(lintConfig("automation", { use_blueprint: { path: "x.yaml" } })).toEqual([]);
		expect(() => lintConfig("automation", { triggers: "nonsense", actions: [null, 3, "x"], conditions: {} })).not.toThrow();
		expect(() => lintConfig("dashboard", { views: "nope" })).not.toThrow();
	});

	it("says nothing about a clean automation", () => {
		const config = {
			alias: "Hall light",
			triggers: [{ trigger: "state", entity_id: "binary_sensor.hall_motion", to: "on" }],
			conditions: [{ condition: "sun", after: "sunset" }],
			actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }, { delay: { minutes: 2 } }, { action: "light.turn_off", target: { entity_id: "light.a" } }],
			mode: "restart"
		};
		expect(lintConfig("automation", config, { knownEntities: new Set(["binary_sensor.hall_motion", "light.a"]) })).toEqual([]);
	});
});
