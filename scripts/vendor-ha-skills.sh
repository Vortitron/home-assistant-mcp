#!/usr/bin/env bash
# Refresh guidance/homeassistant-ai/ from homeassistant-ai/skills (MIT) at one
# pinned commit, then regenerate what is built from it.
#
#   scripts/vendor-ha-skills.sh <40-character commit sha>
#
# Always a full commit sha, never a branch or tag: what we serve to agents as
# instructions must be text somebody read, and a moving name would swap it
# underneath us. Read the diff (git diff guidance/) before committing: these
# files are served to agents as guidance, so check nothing in the new text asks
# an agent to work around a refusal, skip asking the user, or fetch and follow
# something remote. guidance/vome/prefaces/ is where we answer anything odd.
#
# The clone is untrusted input: it is only copied, never run.
set -euo pipefail

SHA="${1:-}"
if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
	echo "usage: $0 <40-character commit sha of homeassistant-ai/skills>" >&2
	exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/guidance/homeassistant-ai"
REPO="https://github.com/homeassistant-ai/skills.git"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git -C "$TMP" init -q src
git -C "$TMP/src" remote add origin "$REPO"
git -C "$TMP/src" fetch -q --depth 1 origin "$SHA"
git -C "$TMP/src" -c advice.detachedHead=false checkout -q FETCH_HEAD
GOT="$(git -C "$TMP/src" rev-parse HEAD)"
if [[ "$GOT" != "$SHA" ]]; then
	echo "fetched $GOT, not $SHA" >&2
	exit 1
fi
DATE="$(git -C "$TMP/src" log -1 --format=%cs)"

rm -rf "$DEST/skills"
mkdir -p "$DEST/skills"
# Only the skill and its licence: the repo's evals, scripts, workflows and
# CLAUDE.md are for its own maintainers.
cp -R "$TMP/src/skills/home-assistant-best-practices" "$DEST/skills/"
cp "$TMP/src/LICENSE" "$DEST/LICENSE"
cat > "$DEST/SOURCE.json" <<EOF
{
	"repo": "https://github.com/homeassistant-ai/skills",
	"commit": "$SHA",
	"committed": "$DATE",
	"license": "MIT",
	"copied": ["LICENSE", "skills/home-assistant-best-practices"]
}
EOF

node "$ROOT/scripts/build-guidance.mjs"
echo "Vendored homeassistant-ai/skills $SHA ($DATE). Now read: git diff -- guidance/"
