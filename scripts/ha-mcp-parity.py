#!/usr/bin/env python3
"""Keep this server ahead of homeassistant-ai/ha-mcp.

ha-mcp is the MCP server Home Assistant users meet first: it sits near the
top of a default install's lists. Whatever it can do, someone will expect us
to do too. parity/ha-mcp.json maps every one of its tools to ours, or says
why we lack it (`gap`) or don't want it (`not-wanted`), and records the
parameters and enum values we last reviewed.

This script reads ha-mcp's current source (a fresh shallow clone, or
--repo PATH), pulls out each tool, its parameters and the values of every
Literal[...] parameter (their polymorphic tools take an `action`, `source`,
`radio`, ... that is where new capability usually appears), and compares:

  new tool             -> not in the map at all: review it
  new parameter/value  -> a mapped tool grew: review whether ours still keeps up
  removed              -> they dropped something: tidy the map

Exit 0 when nothing is unreviewed, 1 when something is (so a scheduled job
can tell), 2 on error.

  python3 -I scripts/ha-mcp-parity.py            # check against latest main
  python3 -I scripts/ha-mcp-parity.py --gaps     # also list our open gaps
  python3 -I scripts/ha-mcp-parity.py --accept   # after review: stamp the
                                                 # current params into the map
                                                 # (new tools land as
                                                 # status "unreviewed")

The clone is untrusted input: it is parsed with `ast`, never imported or run.
"""
from __future__ import annotations

import argparse
import ast
import json
import pathlib
import re
import subprocess
import sys
import tempfile

REPO_URL = "https://github.com/homeassistant-ai/ha-mcp.git"
MAP_PATH = pathlib.Path(__file__).resolve().parent.parent / "parity" / "ha-mcp.json"
STATUSES = ("covered", "partial", "gap", "not-wanted", "unreviewed")
SKIP_PARAMS = {"self", "ctx", "context"}


def _decorator_name(dec: ast.expr) -> str | None:
	fn = dec.func if isinstance(dec, ast.Call) else dec
	return getattr(fn, "id", None) or getattr(fn, "attr", None)


def _literal_values(annotation: ast.expr | None) -> list[str]:
	"""Every string inside any Literal[...] in the annotation."""
	if annotation is None:
		return []
	values: list[str] = []
	for node in ast.walk(annotation):
		if isinstance(node, ast.Subscript) and getattr(node.value, "id", getattr(node.value, "attr", None)) == "Literal":
			for const in ast.walk(node.slice):
				if isinstance(const, ast.Constant) and isinstance(const.value, str):
					values.append(const.value)
	return sorted(set(values))


def extract_tools(repo: pathlib.Path) -> dict[str, dict]:
	tools: dict[str, dict] = {}
	tool_dir = repo / "src" / "ha_mcp" / "tools"
	if not tool_dir.is_dir():
		raise SystemExit(f"error: {tool_dir} not found; has ha-mcp moved its tools?")
	for path in sorted(tool_dir.rglob("*.py")):
		try:
			tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
		except SyntaxError as exc:
			# Exit 2, not a traceback's 1: 1 means "something to review".
			print(f"error: Python {sys.version_info.major}.{sys.version_info.minor} cannot read ha-mcp's "
			      f"{path.name}:{exc.lineno} ({exc.msg}). It is written for a newer Python; run this with "
			      "one, e.g. `uv run --python 3.14 scripts/ha-mcp-parity.py`.", file=sys.stderr)
			raise SystemExit(2) from None
		for node in ast.walk(tree):
			if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
				continue
			decs = [d for d in node.decorator_list if _decorator_name(d) == "tool"]
			if not decs:
				continue
			name = node.name
			tags: list[str] = []
			for d in decs:
				if isinstance(d, ast.Call):
					for kw in d.keywords:
						if kw.arg == "name" and isinstance(kw.value, ast.Constant):
							name = kw.value.value
						elif kw.arg == "tags":
							try:
								tags = sorted(ast.literal_eval(kw.value))
							except ValueError:
								pass
			params: dict[str, list[str]] = {}
			for arg in node.args.args + node.args.kwonlyargs:
				if arg.arg in SKIP_PARAMS:
					continue
				params[arg.arg] = _literal_values(arg.annotation)
			doc = (ast.get_docstring(node) or "").strip().split("\n")[0]
			tools[name] = {
				"file": str(path.relative_to(repo)),
				"tags": tags,
				"summary": doc[:200],
				"params": params,
			}
	if len(tools) < 20:
		raise SystemExit(f"error: only {len(tools)} tools found; the extractor no longer matches ha-mcp's source")
	return tools


def our_tools() -> set[str]:
	"""The tool names this server registers (server.registerTool("name", ...))."""
	src = MAP_PATH.parent.parent / "src"
	names: set[str] = set()
	for path in src.rglob("*.ts"):
		names.update(re.findall(r'registerTool\(\s*"([a-z][a-z0-9_]*)"', path.read_text(encoding="utf-8")))
	return names


def clone_latest(dest: pathlib.Path) -> pathlib.Path:
	subprocess.run(["git", "clone", "--depth", "1", "-q", REPO_URL, str(dest)], check=True)
	return dest


def head_info(repo: pathlib.Path) -> str:
	try:
		out = subprocess.run(
			["git", "-C", str(repo), "log", "-1", "--format=%h %cs"],
			check=True, capture_output=True, text=True,
		)
		return out.stdout.strip()
	except (subprocess.CalledProcessError, FileNotFoundError):
		return "unknown"


def compare(current: dict[str, dict], mapping: dict) -> dict[str, list]:
	mapped = mapping["tools"]
	result: dict[str, list] = {"new_tools": [], "grown": [], "removed": [], "unreviewed": []}
	for name, info in sorted(current.items()):
		entry = mapped.get(name)
		if entry is None:
			result["new_tools"].append((name, info))
			continue
		if entry.get("status") == "unreviewed":
			result["unreviewed"].append((name, info))
		seen = entry.get("params", {})
		new_params = sorted(set(info["params"]) - set(seen))
		new_values = {
			p: sorted(set(v) - set(seen.get(p, [])))
			for p, v in info["params"].items()
			if p in seen and set(v) - set(seen.get(p, []))
		}
		if new_params or new_values:
			result["grown"].append((name, entry, new_params, new_values))
	for name in sorted(set(mapped) - set(current)):
		result["removed"].append(name)
	return result


def accept(current: dict[str, dict], mapping: dict, head: str) -> None:
	from datetime import date
	for name, info in current.items():
		entry = mapping["tools"].setdefault(name, {"status": "unreviewed", "ours": [], "note": ""})
		entry["params"] = info["params"]
		entry["summary"] = info["summary"]
	for name in [n for n in mapping["tools"] if n not in current]:
		del mapping["tools"][name]
	mapping["reviewed_against"] = head
	mapping["reviewed_on"] = date.today().isoformat()
	mapping["tools"] = dict(sorted(mapping["tools"].items()))
	MAP_PATH.write_text(json.dumps(mapping, indent="\t", ensure_ascii=False) + "\n", encoding="utf-8")


def main() -> int:
	ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	ap.add_argument("--repo", type=pathlib.Path, help="an existing ha-mcp checkout instead of a fresh clone")
	ap.add_argument("--gaps", action="store_true", help="also list the map's open gaps and partials")
	ap.add_argument("--accept", action="store_true", help="stamp the current params into the map after review")
	ap.add_argument("--json", action="store_true", help="machine-readable output")
	args = ap.parse_args()

	mapping = json.loads(MAP_PATH.read_text(encoding="utf-8"))
	ours = our_tools()
	for name, entry in mapping["tools"].items():
		if entry.get("status") not in STATUSES:
			print(f"error: {name} has status {entry.get('status')!r}; use one of {STATUSES}", file=sys.stderr)
			return 2
		missing = [t for t in entry.get("ours", []) if t not in ours]
		if missing:
			print(f"error: the map says {name} is answered by {', '.join(missing)}, which no longer exist here",
			      file=sys.stderr)
			return 2

	with tempfile.TemporaryDirectory(prefix="ha-mcp-") as tmp:
		repo = args.repo or clone_latest(pathlib.Path(tmp) / "ha-mcp")
		head = head_info(repo)
		current = extract_tools(repo)

	if args.accept:
		accept(current, mapping, head)
		print(f"map stamped against ha-mcp {head}: {len(current)} tools")
		unreviewed = [n for n, e in mapping["tools"].items() if e["status"] == "unreviewed"]
		if unreviewed:
			print("still to give a status:", ", ".join(unreviewed))
		return 0

	res = compare(current, mapping)
	todo = bool(res["new_tools"] or res["grown"] or res["removed"] or res["unreviewed"])

	if args.json:
		print(json.dumps({
			"ha_mcp": head,
			"reviewed_against": mapping.get("reviewed_against"),
			"tools": len(current),
			"new_tools": [{"name": n, **i} for n, i in res["new_tools"]],
			"grown": [{"name": n, "ours": e.get("ours", []), "status": e["status"], "new_params": p, "new_values": v}
			          for n, e, p, v in res["grown"]],
			"removed": res["removed"],
			"unreviewed": [n for n, _ in res["unreviewed"]],
			"gaps": {n: e for n, e in mapping["tools"].items() if e["status"] in ("gap", "partial")},
			"features": mapping.get("features", {}),
		}, indent=2))
		return 1 if todo else 0

	print(f"ha-mcp {head}: {len(current)} tools (map last reviewed against {mapping.get('reviewed_against')})")
	if not todo:
		print("Nothing new since the last review.")
	for name, info in res["new_tools"]:
		print(f"\nNEW TOOL  {name}  [{', '.join(info['tags'])}]  ({info['file']})")
		print(f"  {info['summary']}")
		for p, vals in info["params"].items():
			print(f"    {p}" + (f" = {' | '.join(vals)}" if vals else ""))
	for name, entry, params, values in res["grown"]:
		ours = ", ".join(entry.get("ours", [])) or "nothing"
		print(f"\nGREW      {name}  (ours: {ours}; status {entry['status']})")
		for p in params:
			vals = current[name]["params"][p]
			print(f"    new param {p}" + (f" = {' | '.join(vals)}" if vals else ""))
		for p, vals in values.items():
			print(f"    {p} gained: {', '.join(vals)}")
	for name, _ in res["unreviewed"]:
		print(f"\nUNREVIEWED {name}: give it a status in parity/ha-mcp.json")
	for name in res["removed"]:
		print(f"\nREMOVED   {name}: gone from ha-mcp; --accept drops it from the map")

	if args.gaps:
		order = {"gap": 0, "partial": 1}
		rows = sorted(
			((n, e) for n, e in mapping["tools"].items() if e["status"] in order),
			key=lambda r: (order[r[1]["status"]], -r[1].get("weight", 1), r[0]),
		)
		print(f"\nOpen: {sum(1 for _, e in rows if e['status'] == 'gap')} gaps, "
		      f"{sum(1 for _, e in rows if e['status'] == 'partial')} partial")
		for n, e in rows:
			print(f"  {e['status']:<8} {n:<38} {e.get('note', '')}")
		for key, feat in mapping.get("features", {}).items():
			if feat["status"] in order:
				print(f"  {feat['status']:<8} [feature] {key:<28} {feat.get('note', '')}")

	return 1 if todo else 0


if __name__ == "__main__":
	sys.exit(main())
