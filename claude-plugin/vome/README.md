# vome

Connects Claude Code to Home Assistant through
[Vome](https://vome.io)'s hosted MCP endpoint. You sign in to Vome in the
browser; there is no key to copy and nothing to run on your machine.

Once connected, Claude can work on the homes you allow, or start a test Home
Assistant to try things on without touching a real one.

## Install

In a terminal (Claude Code 2.1.292 or newer):

```
claude plugin install vome --marketplace Vortitron/home-assistant-mcp
```

Then start Claude Code and run `/mcp`. Pick **plugin:vome:vome** and
**Authenticate**: your browser opens a Vome page.

1. Sign in with GitHub if you are not signed in already. A GitHub account
   older than 30 days starts a free trial by itself; no card.
2. Tick what Claude may do. Homes you already have start on **See**. **Create
   test homes** starts ticked.
3. Press **Approve**. The browser hands Claude Code its access and you can
   close the tab.

Inside a Claude Code session the same install is
`/plugin install vome --marketplace Vortitron/home-assistant-mcp`.

## Try it

Ask Claude: *"Start a test Home Assistant and tell me when it is running."*
It creates one with `vomehome_create_instance` and waits for it to boot. A home
Claude creates is the only one it gets full access to without you ticking it.

## Changing or removing access

Approving makes a key on your Vome account, named after the app and the day
you signed in. Under **Account → API tokens** at vome.io you can change what
it may do, home by home, or revoke it. Locks, alarms, covers, valves and
cameras stay blocked until you allow them there.

To sign out from Claude Code's side, run `/mcp`, pick the server and choose
**Clear authentication**.

## If you have a key instead

A key from the Vome app's **Agent** tab in Home Assistant (no Vome account
needed) or from **Account → API tokens** goes in
[`vome-connect`](../vome-connect/README.md), which asks for it. Install one of
the two, not both: they add the same server under two names, and Claude would
see every tool twice.

## The side panes

[`vome-panes`](../vome-panes/README.md) adds four side panes that show what
Claude is doing to your home as it happens. With this plugin the server's
tools are named `mcp__plugin_vome_vome__<tool>`.

## Privacy

The plugin runs no code of its own on your machine. Claude Code talks to
`vome.io` only, and what it may reach is what you ticked.
