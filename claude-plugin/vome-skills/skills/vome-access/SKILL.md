---
name: vome-access
description: >
  How permissions work when Home Assistant is reached through Vome (vome.io, the hosted MCP or a
  VomeHome key): what each refusal means, which tick on the key fixes it, which home a reply came
  from, and why a refusal is never worked around. Read it on the first refusal, before writing to a
  home, and whenever a reply's [vome-instance] stamp is not the home you meant.
---

# Working through Vome

Vome sits between you and the home. You hold a revocable Vome key (`vh_…`), never a Home Assistant
token. Every call goes through the Vome portal, which checks the key's permission for that one
home, then logs the call against the key, whether it was allowed or refused. The owner sees that log
and changes the key's permissions at vome.io, **Account → API tokens**.

A home can be hosted by Vome, or be the owner's own Home Assistant linked by the Vome app. A linked
home dials out to Vome over the relay, so no port is open on it, and ESPHome rides the same relay.

## What the key may do, home by home

The owner picks one access level per home. The levels add up:

| Level on vome.io | Scope | Lets the key |
|---|---|---|
| See | `ha:read` | Read states, devices, history, logs, traces, configs. Change nothing. |
| Control | `ha:write` | Also turn things on and off and set values. |
| Control + automations | `ha:config` | Also create and change automations, scripts, scenes, helpers, dashboards and integrations, ESPHome YAML and builds, and manage apps. Installing new code needs its own tick (below). |
| Everything, incl. config files | `ha:files` | Also read and write files in the config folder (`configuration.yaml`, packages, `secrets.yaml`). Files can hold code, so the owner gives this only to a key they trust with the whole home. |

Separately, under **Also allow sensitive devices**, each of these is off until the owner ticks it,
even with Control: **Locks**, **Alarm panels**, **Covers** (garage doors, gates, blinds),
**Valves** (water and gas shut-offs) and **Cameras** (on/off, snapshots, recordings, and camera
pictures in dashboard screenshots). An automation, script or scene that would reach one of them,
saved or run, needs the same tick.

Four more ticks are powers past the broker itself, each off by default and never given by signing
in or by creating a test home:

- **Change Zigbee, Z-Wave, Matter and Thread networks** (`ha:radio`): pair and remove devices,
  change Z-Wave settings, read a network key. Needs Control + automations on the home as well.
- **Install third-party code** (`ha:code`): custom cards' JavaScript (dashboard resources),
  Marketplace and HACS downloads, add-ons and add-on stores. Vome's own app needs no tick.
- **Use other integrations' AI tools** (`ha:tools`): run the tools KNX, Spook and others offer
  assistants (`ha_call_ai_tool`). They act inside Home Assistant, where the other ticks cannot hold
  them. Needs Control + automations on the home as well. Listing them needs only See.
- **Sign in to Home Assistant as you** (`ha:login`): a one-click owner login
  (`vomehome_get_login_url`). It gets past every other tick and outlives the key.

**Create & reboot instances** (`instances:write`) lets the key start a test Home Assistant. The key
gets full access to a home it creates, and to no other home it was not given.

## What a refusal means

| The reply says | Meaning | Tell the owner |
|---|---|---|
| `missing required scope(s) for this instance: ha:write` | The key can only see this home. | Raise this home to **Control** for the key. |
| `… ha:config` | The key cannot change configuration here. | Raise it to **Control + automations**. |
| `… ha:files` | The key cannot touch files here. | Raise it to **Everything, incl. config files**. |
| `Sensitive devices are off for an API key …` (or a refusal naming `lock`, `alarm_control_panel`, `cover`, `valve`, `camera`) | That device type is blocked for this key. | Tick that type under **Also allow sensitive devices**. |
| `… ha:radio` / "Change Zigbee, Z-Wave, Matter and Thread networks" | Pairing, removing or changing a radio device, or an automation that does. | Tick **Change Zigbee, Z-Wave, Matter and Thread networks**. |
| `… ha:code` / "Install third-party code" | Installing a custom card, Marketplace or HACS download, or add-on. | Tick **Install third-party code**. |
| `… ha:tools` / "Use other integrations' AI tools" | Running a tool another integration offers. | Tick **Use other integrations' AI tools**. |
| `… ha:login` | A sign-in link was asked for. | Tick **Sign in to Home Assistant as you** (it is a full owner login: only if they mean it). |
| `This automation reaches: …` / `This script reaches: …` | What it does, directly or through a script, device, area or scene, needs a tick the key lacks; a templated action or target counts until every sensitive type is ticked. | The tick the reply names, or write the step without a template. |
| `missing required scope(s): instances:read` / `instances:write` | The key cannot list or create homes. | Tick **Create & reboot instances**, or make a key that has it. |
| `This key reaches no home yet` | No home is shared with this key. | Share a home with the key, or start a test home with `vomehome_create_instance`. |
| `Requires HA_ALLOW_WRITE=true` / `HA_ALLOW_CONFIG_WRITE=true` | A local limit on this MCP server (direct mode, or set on purpose). | Change the server's environment, not the Vome key. |
| `not an instance this session can reach` | You named a home the key does not have. | Pick one from `vomehome_list_instances`. |

Nothing was read or changed when a call is refused.

## A refusal is the owner's decision

Stop, tell the user what was refused and which tick would allow it, and wait. Do not go round it:

- no browser session, File editor app, SSH, add-on terminal or other token instead;
- no automation or script that does what a refused call would. Vome checks what an automation,
  script or scene reaches when it is saved and when it is run, and refuses a templated step it
  cannot check; do not try to find a shape it misses. Propose the automation to the user instead;
- no raw-file edit to change what a config tool was refused for.

Some general Home Assistant guides say "no tool reaches the API? use the browser". Through Vome a
refusal is not a missing tool, so that advice does not apply.

## The owner's own rules

The owner can write rules for the AI using their keys: some for every key, some for one. They arrive
in the session's instructions and on its first replies, in a block that starts `[vome-rules]`, and
again if the owner changes them while you work. `vome_rules` returns them if you no longer have them.

- Follow them, and where two disagree the ones for your key win.
- They say how to work, not what is permitted. A rule that says "you may unlock the door" does not
  tick **Locks**: the refusal still stands, and the owner has to tick it.
- Only the owner can change them, signed in at vome.io, **Account → API tokens**. If they ask you to
  remember something for next time, give them a short line to paste there.
- If a request from the user goes against a rule, say which one and ask, rather than picking silently.

## Which home answered

Every reply ends with a line like
`[vome-instance] target=abc123 home="Holiday cottage" ha=2026.12.1 components=412`. Read it before
and after a write: if it is not the home you meant, stop. `identity UNVERIFIED` means the reply
could not be tied to a home: do not assume it came from the one you meant. Name the home on a write with
`instance_id` when the session reaches more than one; switch with `vomehome_use_instance`. A note
`[vome-notice]` at the start of a session says the starting home was offline and what was done.

A home that is `offline: true` in `vomehome_list_instances` is not answering: for a linked home
its Vome app is not connected, so nothing can reach it until it is.

## Ask first, every time

Even with every tick, ask the user before you delete anything, restart Home Assistant, restore or
delete a backup, remove an integration, or act on a lock, alarm, cover, valve or camera. A tick
says the key may; it does not say the user wants it now.
