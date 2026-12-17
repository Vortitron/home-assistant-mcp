# vome-skills

Guides Claude reads before it changes your Home Assistant, as Claude Code
skills. They are the same guides the Vome MCP server serves to every client
(`ha_get_guide`, and `skill://` resources), so Claude Code has them without
asking the server.

| Skill | What it covers |
|---|---|
| `home-assistant-best-practices` | Native triggers and conditions before templates, helpers before template sensors, entity ids over device ids, automation modes, safe renames, dashboards. From [homeassistant-ai/skills](https://github.com/homeassistant-ai/skills) (MIT), unchanged, with a note on top saying how it applies through Vome. |
| `vome-access` | What each Vome refusal means and which tick on the key at vome.io allows it; which home a reply came from; why a refusal is never worked around. |
| `vome-safe-changes` | Read first, check the configuration, change one thing, read the best-practice warnings, prove it worked, and how to put it back. |
| `vome-esphome` | Edit, validate, flash and check an ESPHome device over the Vome relay. |
| `vome-node-red` | Change one Node-RED tab without disturbing the others. |

## Install

```
claude plugin install vome-skills --marketplace Vortitron/home-assistant-mcp
```

It adds no server and no tools: install it beside
[`vome`](../vome/README.md) or [`vome-connect`](../vome-connect/README.md),
which connect Claude Code to your homes.

## Where the text comes from

These files are generated. The source is `guidance/` in this repository; run
`npm run guidance` after changing it, and a test fails until the plugin and
the server match it again. The best-practices guide is pinned to one commit of
homeassistant-ai/skills and refreshed with `scripts/vendor-ha-skills.sh <sha>`.
Its licence is in `skills/home-assistant-best-practices/LICENSE`.
