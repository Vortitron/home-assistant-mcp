---
name: vome-esphome
description: >
  Changing an ESPHome device through the Vome MCP server: read its YAML, edit it, validate, build
  and flash over the relay, then read the device's logs to prove it works. Read it before adding a
  sensor, changing a pin, or flashing any ESPHome device.
---

# ESPHome through Vome

ESPHome commands go through the Vome relay to the ESPHome app in the home, so they work with no
port open. Reading needs **See**; writing YAML, building and flashing need **Control +
automations** on that home. The home needs the Vome app at 0.3.30 or later.

A device that takes a bad build is offline until someone reaches it with a cable. Flash only what
validated, and only when the user expects the device to restart.

## The order

1. `esphome_dashboard_info`: is ESPHome reachable, and can it flash and stream logs right now?
2. `esphome_list_devices` (with `filter`) to find the configuration file name.
3. `esphome_get_config` to read the YAML. Change that, not a version from memory.
4. `esphome_list_migrations` if the file is old: it names spellings ESPHome has renamed.
5. Small change: `esphome_edit_config` with exact find-and-replace edits. New file or large
   rewrite: `esphome_save_config` (from the local server, `yaml_path` reads a file instead of
   pasting it).
6. `esphome_validate`. Fix every error before going on.
7. `esphome_upload` builds and flashes over the air, and validates first. A build takes minutes:
   it runs as a job the server follows, so wait for it to finish.
8. `esphome_logs` to watch the device boot, join Wi-Fi and report the new sensor. Then check the
   entity in Home Assistant with `ha_get_state`.

`esphome_compile` builds without flashing, to check a large change. After a build fails with
stale-cache errors, `esphome_clean` and build again.

## Good practice

- Keep passwords and keys in `secrets.yaml` and refer to them with `!secret`; never write them
  into the device YAML or the chat.
- A device that should call Home Assistant actions needs ESPHome's "allow the device to perform
  Home Assistant actions": read and set it with `ha_config_entry_options` on the device's ESPHome
  config entry (`ha_list_config_entries` with `domain=esphome`). Send back every field you read,
  with only that one changed.
- A device that needs its own Home Assistant or MQTT login gets one from
  `ha_provision_service_login`, which writes the password where it is needed and never shows it.
- Change one thing per flash, so a device that stops answering has one suspect.
