---
name: vome-safe-changes
description: >
  The safe order for changing a Home Assistant home through the Vome MCP server: read first,
  check the configuration, make one change, read the best-practice warnings, then prove it worked
  with traces, history and logs, and know how to put it back. Read it before changing
  automations, scripts, dashboards, helpers, config files or integrations.
---

# Changing a home safely

One change at a time, each one checked. The user is relying on this home working tonight.

## 1. Read before you write

- Confirm the target: the `[vome-instance]` line on your last reply names the home (see
  `vome-access`).
- Read the current object: `ha_get_automation`, `ha_get_script`, `ha_get_dashboard`,
  `ha_list_helpers`, `ha_read_config_file`. Change that copy; do not rebuild it from memory.
- Check every entity id you will use: `ha_list_entities` (search, domain, area) or `ha_get_state`.
  Prefer area, floor or label targets where the home has them (`ha_list_areas`, `ha_list_labels`).
- Before renaming or removing anything, find what uses it first. The best-practice guide's
  `references/safe-refactoring.md` says how.

## 2. Know the starting point

- `ha_check_config` before a change to configuration files, so a problem you find afterwards is
  known to be yours.
- `ha_get_system_log` for errors that were already there.
- Before anything you cannot take back (deleting an integration, a device, a dashboard, a person,
  a user; restoring a backup; upgrading), ask the user, and offer a backup first. Wait for the
  answer.

## 3. Make one change

- Automations, scripts and dashboards: `ha_set_automation`, `ha_set_script`, `ha_save_dashboard`.
  Each reply can carry `best_practice` warnings. They do not stop the save. Fix what they point
  at, or tell the user why you kept it. Pass `check_only: true` to get the warnings without saving.
- Helpers: `ha_set_helper`, never YAML, unless the helper needs a key the form has no field for.
- Config files (needs **Everything, incl. config files**): `ha_edit_config_file` with exact
  find-and-replace edits rather than rewriting the whole file. It checks the configuration
  afterwards and puts the file back if the check fails. Never edit `.storage/`.
- Integrations: `ha_config_flow` and `ha_config_entry_options`, not `configuration.yaml`.

## 4. Prove it worked

- `ha_check_config` after file edits; `ha_get_state automation.<name>` should be `on`, not
  `unavailable` (unavailable means Home Assistant could not load it: read `ha_get_system_log`).
- Run it only if running it is harmless and the user agrees: `ha_trigger_automation`. Otherwise
  wait for the real trigger, with `ha_watch_states` if it is soon.
- `ha_list_traces` then `ha_get_trace`: `failed_at` names the step that stopped it.
- `ha_get_history` and `ha_get_logbook` show what the devices actually did.
- Say what you checked, and what you could not.

## 5. Putting it back

<!-- if-tool vome_undo_change -->
Every change a Vome key makes to a home's configuration is listed by `vome_list_changes`, and
`vome_undo_change` puts one back. The copy of what was there before stays in the home, not on Vome.
The owner sees the same list on the home's page at vome.io and can undo from there. Undo is a change
too: it needs the same access level the change did, and it refuses if the object has changed again
since, unless you pass `force` after asking the user.
<!-- else -->
Vome is adding an undo for changes made through a key (`vome_list_changes`, `vome_undo_change`).
Until this server has those tools, keep your own way back: before you change an object, keep the
copy you read in step 1, and if the change goes wrong save that copy back with the same tool.
<!-- end-if -->

A full backup restore is not an undo: it throws away everything since the backup, and restarts
Home Assistant. Use it only when the user asks for it.
