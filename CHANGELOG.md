# Changes that need action at an upgrade

What an existing installation has to do by hand when it moves to a newer
build: a changed default, a removed variable, a moved file. Newest first.
Everything else is in the commit log.

## 2026-12-17

- **`VAULT_EXCLUDE`: the default list is now `.obsidian, .trash`.**
  Earlier builds hid two more folders when the variable was not set,
  named after one particular vault. An installation that needs anything
  hidden besides the two dot-folders must now say so in its settings
  file, for example

  ```sh
  VAULT_EXCLUDE=Private, Logs/raw, .obsidian, .trash
  ```

  and must do it **before** the new binary is started. From its first
  start the server treats every folder the list does not name as an
  ordinary one: it is in the tree and in search, its files are served
  and copied to the devices with the offline mode on, they can be
  edited, renamed and deleted, the folder above it can be renamed and
  deleted, and saves there are pushed when push on write is on. The
  server does not say at start which list is in force. A value replaces
  the default list; dot-names are hidden whatever it holds. An
  installation that already sets `VAULT_EXCLUDE` needs no change.

  If the new binary was started without the list: set the variable and
  restart. The folders are refused again at once; a device with the
  offline mode on removes its copies of them at its next sync with the
  server, so a device that stays offline keeps them until then (read
  from the code, not tried). See `DEPLOY.md`, "Upgrades".
