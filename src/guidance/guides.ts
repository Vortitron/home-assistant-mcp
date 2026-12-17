import { GUIDES, HA_SKILLS_COMMIT, HA_SKILLS_REPO, type GuideData } from "./guides.generated.js";

/**
 * The guides this server hands to agents: Vome's own (how permissions,
 * refusals, safe changes, ESPHome and Node-RED work here) and
 * homeassistant-ai/skills' Home Assistant best practices (MIT, vendored at a
 * pinned commit). Their text lives in guidance/ and is compiled into
 * guides.generated.ts by scripts/build-guidance.mjs, so the server needs no
 * files beside dist/ and the hosted deploy (which ships dist/ only) serves the
 * same text as `npx`.
 *
 * Three ways to read them, so every kind of client can: MCP resources
 * (`skill://<guide>/<file>`, the URI form ha-mcp and FastMCP's skills use),
 * MCP prompts for the workflows, and the `ha_get_guide` tool for clients that
 * only call tools.
 */

export type { GuideData };
export { HA_SKILLS_COMMIT, HA_SKILLS_REPO };

export const SKILL_URI_PREFIX = "skill://";

export function listGuides(): readonly GuideData[] {
	return GUIDES;
}

export function findGuide(name: string): GuideData | undefined {
	const wanted = name.trim().replace(/^skill:\/\//, "").replace(/\/+$/, "");
	return GUIDES.find((guide) => guide.name === wanted);
}

export function guideUri(guide: string, path: string): string {
	return `${SKILL_URI_PREFIX}${guide}/${path}`;
}

export function mimeTypeFor(path: string): string {
	if (path.endsWith(".md")) return "text/markdown";
	if (path.endsWith(".yaml") || path.endsWith(".yml")) return "application/yaml";
	return "text/plain";
}

/** GitHub's heading anchor: lower case, punctuation dropped, each space a hyphen. */
export function headingSlug(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

/**
 * One section of a markdown file, from the heading whose anchor is `anchor` to
 * the next heading of the same or a higher level. Lines inside code fences are
 * never headings (a YAML comment starts with `#` too).
 */
export function sectionOf(markdown: string, anchor: string): string | undefined {
	const lines = markdown.split("\n");
	let fence = false;
	let start = -1;
	let level = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (/^\s*(```|~~~)/.test(line)) {
			fence = !fence;
			continue;
		}
		if (fence) continue;
		const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (!heading) continue;
		const depth = heading[1]?.length ?? 0;
		if (start >= 0 && depth <= level) {
			return lines.slice(start, i).join("\n").trimEnd();
		}
		if (start < 0 && headingSlug(heading[2] ?? "") === anchor) {
			start = i;
			level = depth;
		}
	}
	return start >= 0 ? lines.slice(start).join("\n").trimEnd() : undefined;
}

/** Every anchor in a markdown file, for saying what there is when one is not found. */
export function anchorsOf(markdown: string): string[] {
	const out: string[] = [];
	let fence = false;
	for (const line of markdown.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			fence = !fence;
			continue;
		}
		const heading = fence ? null : /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
		if (heading) out.push(headingSlug(heading[1] ?? ""));
	}
	return out;
}

export type GuideLookup =
	| { ok: true; guide: GuideData; path: string; anchor?: string; text: string }
	| { ok: false; message: string };

/**
 * Finds what `name` and `file` point at. `file` may carry the guide's name
 * (`home-assistant-best-practices/references/scenes.md`), a `skill://` prefix
 * and a `#section` anchor, which is how the best-practice warnings name them,
 * so a warning's `guide` can be passed back as it is.
 */
export function lookupGuide(name?: string, file?: string): GuideLookup {
	let guideName = name?.trim() || undefined;
	let path = file?.trim().replace(/^skill:\/\//, "") || undefined;
	let anchor: string | undefined;
	if (path?.includes("#")) {
		const at = path.indexOf("#");
		anchor = path.slice(at + 1) || undefined;
		path = path.slice(0, at) || undefined;
	}
	if (path) {
		const slash = path.indexOf("/");
		const head = slash > 0 ? path.slice(0, slash) : path;
		if (findGuide(head)) {
			if (guideName && guideName !== head) {
				return { ok: false, message: `file names guide '${head}' but name is '${guideName}'. Give one.` };
			}
			guideName = head;
			path = slash > 0 ? path.slice(slash + 1) || undefined : undefined;
		}
	}
	if (!guideName && path) {
		const holders = GUIDES.filter((guide) => path !== undefined && guide.files[path] !== undefined);
		if (holders.length === 1 && holders[0]) guideName = holders[0].name;
		else if (holders.length > 1) {
			return {
				ok: false,
				message: `'${path}' is in more than one guide (${holders.map((g) => g.name).join(", ")}); give name.`
			};
		}
	}
	if (!guideName) {
		return { ok: false, message: `No guide has a file '${path}'. Call ha_get_guide with no arguments to list them.` };
	}
	const guide = findGuide(guideName);
	if (!guide) {
		return {
			ok: false,
			message: `No guide is called '${guideName}'. There are: ${GUIDES.map((g) => g.name).join(", ")}.`
		};
	}
	const filePath = path ?? "SKILL.md";
	const whole = guide.files[filePath];
	if (whole === undefined) {
		return {
			ok: false,
			message: `Guide '${guide.name}' has no file '${filePath}'. Its files: ${Object.keys(guide.files).join(", ")}.`
		};
	}
	if (!anchor) return { ok: true, guide, path: filePath, text: whole };
	const section = sectionOf(whole, anchor);
	if (section === undefined) {
		return {
			ok: false,
			message:
				`'${filePath}' in '${guide.name}' has no section '#${anchor}'. Its sections: ` +
				`${anchorsOf(whole).map((a) => `#${a}`).join(", ")}.`
		};
	}
	return { ok: true, guide, path: filePath, anchor, text: section };
}

/** The list an agent starts from: each guide, what it is for, how to read it. */
export function guideIndex(): string {
	const lines = [
		"# Guides on this server",
		"",
		"Read the matching guide before you build or change something in a home. Each is also an MCP resource " +
			"(skill://<guide>/<file>) and a Claude Code skill (plugin vome-skills).",
		""
	];
	for (const guide of GUIDES) {
		const from =
			guide.source === "vome" ? "Vome" : `homeassistant-ai/skills (MIT) at ${HA_SKILLS_COMMIT.slice(0, 12)}`;
		lines.push(`## ${guide.name}`, "", `${guide.summary} (from ${from})`, "");
		const others = Object.keys(guide.files).filter((path) => path !== "SKILL.md" && path !== "LICENSE");
		lines.push(`Read: ha_get_guide name="${guide.name}"`);
		if (others.length > 0) {
			lines.push(`Its other files (ha_get_guide name="${guide.name}" file="<file>"): ${others.join(", ")}`);
		}
		lines.push("");
	}
	lines.push(
		'A file can be cut to one section: file="references/triggers-and-conditions.md#native-conditions". ' +
			"The best-practice warnings on ha_set_automation, ha_set_script and ha_save_dashboard name theirs that way."
	);
	return lines.join("\n");
}
