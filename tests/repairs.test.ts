import { describe, expect, it } from "vitest";
import { describeIssue, translationOwners, type RepairIssue } from "../src/tools/repairs.js";

/**
 * Shapes taken from GamlaBio on 17 Dec 2026 (Spook 6.0.0, HA 2026.12.2), where
 * every one of Spook's 26 repairs came back with title and description null:
 * Spook raises them (domain "spook") *about* something else (issue_domain
 * "automation", "homeassistant", ...), and its words are under its own domain.
 */
const resources: Record<string, string> = {
	"component.spook.issues.automation_unknown_entity_references.title": "{automation} uses things that are gone",
	"component.spook.issues.automation_unknown_entity_references.description":
		"[{automation}]({edit}) (`{entity_id}`) still uses entity names I couldn't find.\n\n{entities}",
	"component.spook.issues.empty_areas.title": "Empty area: {area}",
	"component.spook.issues.empty_areas.fix_flow.step.init.title": "Empty area: {area}",
	"component.spook.issues.empty_areas.fix_flow.step.init.description": "The area {area} has no devices.",
	"component.spook.issues.empty_areas.fix_flow.step.init.menu_options.remove": "Remove this empty area",
	"component.spook.issues.empty_areas.fix_flow.step.init.menu_options.ignore": "Keep it, stop telling me",
	"component.homeassistant.issues.deprecated_yaml.title": "The {integration_title} YAML configuration is being removed",
	"component.homeassistant.issues.deprecated_yaml.fix_flow.step.confirm.description": "Remove {domain} from YAML.",
	"component.backup.issues.automatic_backup_failed_create.title": "Automatic backup could not be created",
	"component.backup.issues.automatic_backup_failed_create.description": "Please check the logs."
};

const spookAutomation: RepairIssue = {
	domain: "spook",
	issue_domain: "automation",
	issue_id: "automation_unknown_entity_references_automation.sam_superchill_2h_20f71647",
	translation_key: "automation_unknown_entity_references",
	translation_placeholders: {
		automation: "Sam Superchill (2h)",
		edit: "/config/automation/edit/sam_superchill_2h",
		entity_id: "automation.sam_superchill_2h",
		entities: "- `automation.sync_sam_hvac_with_desired_temperature`"
	}
};

describe("describeIssue", () => {
	it("reads an issue's words from the integration that raised it, not the one it is about", () => {
		const text = describeIssue(spookAutomation, resources);
		expect(text.title).toBe("Sam Superchill (2h) uses things that are gone");
		expect(text.description).toContain("automation.sync_sam_hvac_with_desired_temperature");
		expect(text).not.toHaveProperty("fix_options");
	});

	it("describes a fixable issue by its fix flow's first step, and lists the choices", () => {
		const text = describeIssue(
			{
				domain: "spook",
				issue_domain: "homeassistant",
				issue_id: "empty_areas_spooky_toilet",
				translation_key: "empty_areas",
				translation_placeholders: { area: "Spooky Toilet" },
				is_fixable: true
			},
			resources
		);
		expect(text.title).toBe("Empty area: Spooky Toilet");
		expect(text.description).toBe("The area Spooky Toilet has no devices.");
		expect(text.fix_options).toEqual({ remove: "Remove this empty area", ignore: "Keep it, stop telling me" });
	});

	it("covers Home Assistant raising an issue about another integration", () => {
		const text = describeIssue(
			{
				domain: "homeassistant",
				issue_domain: "supernotify",
				issue_id: "deprecated_yaml_supernotify",
				translation_key: "deprecated_yaml",
				translation_placeholders: { integration_title: "Supernotify", domain: "supernotify" }
			},
			resources
		);
		expect(text.title).toBe("The Supernotify YAML configuration is being removed");
		expect(text.description).toBe("Remove supernotify from YAML.");
	});

	it("still works for an issue with one domain, and says null when there are no words", () => {
		expect(
			describeIssue({ domain: "backup", issue_id: "automatic_backup_failed", translation_key: "automatic_backup_failed_create" }, resources)
				.title
		).toBe("Automatic backup could not be created");
		expect(describeIssue({ domain: "nowhere", issue_id: "x" }, resources)).toEqual({ title: null, description: null });
	});
});

describe("translationOwners", () => {
	it("asks for the raiser's translations as well as the subject's", () => {
		expect(translationOwners([spookAutomation, { domain: "backup", issue_id: "a" }])).toEqual(["spook", "automation", "backup"]);
	});
});
