---
name: vome-node-red
description: >
  Reading and changing Node-RED flows with the nodered_* tools: one tab at a time, with the
  revision check that stops you overwriting someone's edit. Read it before creating or changing a
  Node-RED flow.
---

# Node-RED flows

The `nodered_*` tools talk to the Node-RED editor's API. They reach it only when this MCP server
was started with `NODERED_URL` (and a login if Node-RED has one). Vome's hosted endpoint does not
carry Node-RED, so there these tools say it is not configured. Writes are gated like automations
(`HA_ALLOW_WRITE` and `HA_ALLOW_CONFIG_WRITE`).

If the home does not already use Node-RED for this job, a Home Assistant automation is usually
the better home for new logic: it is checked when saved, it has traces, and Vome's permissions
cover it. Ask the user which they want.

## The order

1. `nodered_get_flows`: every tab with its id and label, and the revision (`rev`).
2. `nodered_get_flow` for the tab you will change.
3. `nodered_list_nodes` before using a node type, to check it is installed.
4. Change that tab's nodes, keeping every node id and wire you are not changing.
5. `nodered_update_flow` to replace that one tab, or `nodered_create_flow` for a new tab. Neither
   touches other tabs.
6. Read the tab back with `nodered_get_flow`, then watch what it drives in Home Assistant
   (`ha_get_state`, `ha_get_logbook`).

`nodered_set_flows` replaces everything and redeploys. Use it only to rewrite every tab on
purpose, and pass the `rev` you read so a change someone made in the editor meanwhile is refused
rather than lost. `nodered_delete_flow` cannot be undone from here: ask first.

## Good practice

- Home Assistant nodes refer to entities by id: check each one with `ha_list_entities` first.
- Keep credentials in Node-RED's credential store (the node's own credential fields), not in
  function nodes or flow JSON.
- Give new nodes a `name` that says what they do: the next person reads the flow, not your chat.
