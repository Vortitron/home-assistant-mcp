#!/usr/bin/env node
/* global process, console */
/**
 * Builds everything that is generated from guidance/, the one source of truth
 * for the guides this server hands to agents:
 *
 *   src/guidance/guides.generated.ts       what the server serves (resources,
 *                                          prompts, ha_get_guide)
 *   claude-plugin/vome-skills/skills/...   the same guides as Claude Code skills
 *
 *   node scripts/build-guidance.mjs          write them
 *   node scripts/build-guidance.mjs --check  exit 1 if either has drifted
 *
 * Two sources go in:
 *   guidance/homeassistant-ai/  homeassistant-ai/skills (MIT) at a pinned
 *                               commit, copied unchanged by
 *                               scripts/vendor-ha-skills.sh
 *   guidance/vome/skills/       our own guides
 * plus guidance/vome/prefaces/<skill>.md, put at the top of a vendored skill's
 * SKILL.md (after its front matter) to say how it applies through Vome.
 *
 * Our own text may say different things depending on which tools this server
 * has, so a guide never promises a tool that is not here yet:
 *
 *   <!-- if-tool vome_undo_change -->  ...  <!-- else -->  ...  <!-- end-if -->
 *
 * The tool names are read from src/ the same way scripts/ha-mcp-parity.py
 * reads them. When a tool lands or goes, the drift test fails until this is
 * run again, which is the prompt to reread the guide that mentions it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const GENERATED_TS = "src/guidance/guides.generated.ts";
export const PLUGIN_SKILLS = "claude-plugin/vome-skills/skills";

const VENDOR = "guidance/homeassistant-ai";
const VOME_SKILLS = "guidance/vome/skills";
const PREFACES = "guidance/vome/prefaces";

function posix(path) {
	return path.split(sep).join("/");
}

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir).sort()) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else out.push(full);
	}
	return out;
}

/** Tool names this server registers, as scripts/ha-mcp-parity.py finds them. */
export function registeredTools(root = ROOT) {
	const names = new Set();
	for (const file of walk(join(root, "src"))) {
		if (!file.endsWith(".ts") || posix(relative(root, file)) === GENERATED_TS) continue;
		for (const match of readFileSync(file, "utf8").matchAll(/registerTool\(\s*"([a-z][a-z0-9_]*)"/g)) {
			names.add(match[1]);
		}
	}
	return names;
}

/** Resolves <!-- if-tool NAME --> blocks; the marker lines themselves are dropped. */
export function applyToolConditions(text, tools) {
	const pattern = /^<!-- if-tool ([a-z0-9_]+) -->\n([\s\S]*?)(?:^<!-- else -->\n([\s\S]*?))?^<!-- end-if -->\n/gm;
	const out = text.replace(pattern, (_all, name, yes, no) => (tools.has(name) ? yes : (no ?? "")));
	if (/<!-- (?:if-tool|else|end-if)/.test(out)) {
		throw new Error("an if-tool block is not closed, or is nested (they cannot be)");
	}
	return out;
}

/** The front matter's `name` and `description` (a folded `>` block or one line). */
export function frontMatter(text) {
	const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!match) throw new Error("no front matter");
	const lines = match[1].split("\n");
	const field = (key) => {
		const at = lines.findIndex((line) => line.startsWith(`${key}:`));
		if (at < 0) return "";
		const inline = lines[at].slice(key.length + 1).trim();
		if (!/^[>|]-?$/.test(inline)) return inline.replace(/^["']|["']$/g, "");
		const body = [];
		for (const line of lines.slice(at + 1)) {
			if (line.trim() !== "" && !/^\s/.test(line)) break;
			body.push(line.trim());
		}
		// Folded: lines join with a space, a blank line is a paragraph break.
		return body
			.join("\n")
			.split(/\n{2,}/)
			.map((para) => para.split("\n").join(" ").trim())
			.filter(Boolean)
			.join("\n\n");
	};
	return { name: field("name"), description: field("description"), end: match[0].length };
}

function guideFrom(root, dir, source, tools, commit) {
	const files = {};
	for (const file of walk(dir)) {
		files[posix(relative(dir, file))] = readFileSync(file, "utf8");
	}
	const skill = files["SKILL.md"];
	if (skill === undefined) throw new Error(`${dir} has no SKILL.md`);
	const meta = frontMatter(skill);
	const dirName = posix(dir).split("/").pop();
	if (meta.name !== dirName) throw new Error(`${dir}: front matter name '${meta.name}' is not the folder name`);
	if (source === "vome") {
		for (const [path, text] of Object.entries(files)) {
			if (path.endsWith(".md")) files[path] = applyToolConditions(text, tools);
		}
	}
	const prefacePath = join(root, PREFACES, `${meta.name}.md`);
	if (existsSync(prefacePath)) {
		const preface = applyToolConditions(readFileSync(prefacePath, "utf8"), tools).replaceAll("{{commit}}", commit.slice(0, 12));
		files["SKILL.md"] = `${skill.slice(0, meta.end)}\n${preface}\n${skill.slice(meta.end)}`;
	}
	if (source === "homeassistant-ai") {
		files["LICENSE"] = readFileSync(join(root, VENDOR, "LICENSE"), "utf8");
	}
	return {
		name: meta.name,
		source,
		summary: meta.description.split("\n\n")[0],
		description: meta.description,
		files
	};
}

/** Every guide, ours first, as the server and the plugin carry them. */
export function buildGuides(root = ROOT) {
	const tools = registeredTools(root);
	const source = JSON.parse(readFileSync(join(root, VENDOR, "SOURCE.json"), "utf8"));
	const guides = [];
	for (const name of readdirSync(join(root, VOME_SKILLS)).sort()) {
		guides.push(guideFrom(root, join(root, VOME_SKILLS, name), "vome", tools, source.commit));
	}
	for (const name of readdirSync(join(root, VENDOR, "skills")).sort()) {
		guides.push(guideFrom(root, join(root, VENDOR, "skills", name), "homeassistant-ai", tools, source.commit));
	}
	return { guides, source };
}

/** Path (relative to the repo) → content, for every generated file. */
export function buildOutputs(root = ROOT) {
	const { guides, source } = buildGuides(root);
	const outputs = new Map();
	const data = guides.map((guide) => ({ ...guide }));
	outputs.set(
		GENERATED_TS,
		[
			"// Generated by scripts/build-guidance.mjs from guidance/. Do not edit:",
			"// change guidance/ and run `npm run guidance`.",
			"",
			"export interface GuideData {",
			"\tname: string;",
			'\tsource: "vome" | "homeassistant-ai";',
			"\tsummary: string;",
			"\tdescription: string;",
			"\t/** Path inside the guide (SKILL.md, references/…) → text. */",
			"\tfiles: Readonly<Record<string, string>>;",
			"}",
			"",
			`export const HA_SKILLS_REPO = ${JSON.stringify(source.repo)};`,
			`export const HA_SKILLS_COMMIT = ${JSON.stringify(source.commit)};`,
			"",
			`export const GUIDES: readonly GuideData[] = ${JSON.stringify(data, null, "\t")};`,
			""
		].join("\n")
	);
	for (const guide of guides) {
		for (const [path, text] of Object.entries(guide.files)) {
			outputs.set(`${PLUGIN_SKILLS}/${guide.name}/${path}`, text);
		}
	}
	return outputs;
}

/** Generated files that differ from disk, are missing, or should not be there. */
export function drift(root = ROOT) {
	const outputs = buildOutputs(root);
	const problems = [];
	for (const [path, text] of outputs) {
		const full = join(root, path);
		if (!existsSync(full)) problems.push(`missing: ${path}`);
		else if (readFileSync(full, "utf8") !== text) problems.push(`differs: ${path}`);
	}
	const pluginDir = join(root, PLUGIN_SKILLS);
	if (existsSync(pluginDir)) {
		for (const file of walk(pluginDir)) {
			const path = posix(relative(root, file));
			if (!outputs.has(path)) problems.push(`not generated: ${path}`);
		}
	}
	return problems;
}

function write(root = ROOT) {
	rmSync(join(root, PLUGIN_SKILLS), { recursive: true, force: true });
	for (const [path, text] of buildOutputs(root)) {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, text);
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	if (process.argv.includes("--check")) {
		const problems = drift();
		if (problems.length > 0) {
			console.error(`Generated guidance is out of date (run: npm run guidance):\n  ${problems.join("\n  ")}`);
			process.exit(1);
		}
		console.log("Generated guidance is up to date.");
	} else {
		write();
		console.log(`Wrote ${GENERATED_TS} and ${PLUGIN_SKILLS}/.`);
	}
}
