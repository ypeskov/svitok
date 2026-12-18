# Production deployment plan

This is a plan for whoever installs the server. It was written on a
development machine with no access to any production server: the steps
marked "not tried" have not been run anywhere by the authors.

The names in this file are examples; put the installation's own in their
place:

| Example | Stands for |
|---|---|
| `vault` (user and group) | the Unix user that owns the vault and runs the other programs that write to it |
| `/home/vault/vault` | the vault folder |
| `/home/vault/svitok` | the server's own folder: safety store, session state, rclone config |
| `/home/vault/vault-sync` | scripts, logs and local backup dir of the periodic sync |
| `/home/vault/vault-backup-<date>.tar.gz` | the backup taken before starting |
| `vault.example.org` | the site's domain |
| `127.0.0.1:3000` | the loopback address the server listens on |
| `remote:` | the rclone remote of the cloud storage (Google Drive in the examples) |
| `remote:Vault` | the cloud folder kept in step with the vault |
| `remote:Vault-bisync-backup` | the cloud folder for what the periodic sync replaced; outside `remote:Vault` |
| `vaultpush:` | the server's own rclone remote, rooted at the folder `Vault` |
| `notify` | the command that sends an alert to the owner |

The plan assumes: the vault is on ext4, everything in it is owned by one
user, there are no symlinks in it, and the other programs that write to it
(`ob sync` of obsidian-headless, cron scripts) run as that user.

To find out before starting (see "To decide before starting" at the end):
CPU architecture, kernel version, whether a web server already listens on
ports 80/443, and the domain name.

## What gets installed

| Thing | Where | Notes |
|---|---|---|
| `vaultd` | `/usr/local/bin/vaultd` | One static binary, about 9 MB, frontend embedded. No runtime, no database |
| Configuration | `/etc/svitok/env` | Mode 0600, owner root. Contains secrets |
| Safety store | `/home/vault/svitok/safety` | Same filesystem as the vault, outside it. Versions replaced by the web UI, kept 7 days |
| Session state | `/home/vault/svitok/state` | One small JSON file |
| systemd unit | `/etc/systemd/system/svitok.service` | Runs as `vault`, the same user as the other writers, so files keep their owner |
| Reverse proxy | Caddy (or the existing web server) | Terminates TLS; `vaultd` itself only listens on 127.0.0.1 |

Nothing is installed inside the vault. The only files `vaultd` ever creates
there, besides the notes the owner saves, are its temp files next to the
note being saved (`.svitok-<random>.tmp`), which exist for milliseconds and
are dot-files, like the other tools' temp files.

### Resources (measured on a development machine, a vault of 470 notes)

- Memory: 30 MB idle, 36 MB after searches with a browser connected. The
  unit below caps it at 256 MB.
- CPU: idle between requests. A search reads every note (about 60 ms). A
  sign-in costs one Argon2 computation (19 MB of memory while it runs).
- Disk: the safety store holds one copy of each version the web UI
  replaced, for 7 days. With notes of a few kilobytes this stays in the low
  megabytes; attachments are never copied there (the UI cannot change them).
- inotify: one watch per visible folder (about 80). The default limit is
  far above that.
- Network: no outbound connections, except to Google's token endpoint
  during a Google sign-in.

## Pre-flight checklist

Do these in order. Stop at the first one that does not hold.

1. **Take a fresh backup of the vault and verify it can be read back.**
   The vault is not under version control; this is the only undo for
   anything unforeseen.
   ```sh
   sudo -u vault tar -C /home/vault -czf /home/vault/vault-backup-$(date +%F).tar.gz vault
   tar -tzf /home/vault/vault-backup-$(date +%F).tar.gz | wc -l     # compare with: find vault | wc -l
   ```
   Copy the archive off the server as well.
2. Kernel 5.6 or newer (`uname -r`), and the vault's filesystem is ext4
   (`findmnt -T /home/vault/vault`). `vaultd` checks at start
   that atomic exchange works and refuses to run if it does not.
3. Architecture (`uname -m`): `x86_64` needs `vaultd-linux-amd64`,
   `aarch64` needs `vaultd-linux-arm64`.
4. Ports 80 and 443 are free, or an existing web server can take one more
   site. Port 3000 on loopback is free (`ss -ltn`), or pick another in
   `LISTEN_ADDR`.
5. The domain's DNS record points to the server.
6. An authenticator app is at hand (for the one-time codes).

## Steps

### 1. Build and install the binary (on the production server)

Production builds from the repository itself; nothing is copied from the
development VM. Needs Go 1.27 and Node.js 22.13+.

```sh
git clone https://github.com/ypeskov/svitok.git && cd svitok    # or: git pull
make release          # bin/vaultd-linux-amd64 and bin/vaultd-linux-arm64, static, frontend embedded
sudo install -m 0755 bin/vaultd-linux-$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/') /usr/local/bin/vaultd
```

### 2. Directories and secrets

```sh
sudo -u vault mkdir -p -m 0700 /home/vault/svitok/safety /home/vault/svitok/state
sudo mkdir -p -m 0700 /etc/svitok

vaultd hash-password     # type the password; prints the hash
vaultd new-totp          # prints the secret, an otpauth:// address and its QR code; add it to the authenticator app
```

The QR code is drawn in the terminal, so it can be scanned from an SSH
session; the window has to be about 50 by 30 characters.

`/etc/svitok/env` (mode 0600, owner root):

```sh
VAULT_ROOT=/home/vault/vault
VAULT_SAFETY_DIR=/home/vault/svitok/safety
VAULT_STATE_DIR=/home/vault/svitok/state
VAULT_PUBLIC_URL=https://vault.example.org
LISTEN_ADDR=127.0.0.1:3000

VAULT_PASSWORD_HASH=$argon2id$v=19$m=19456,t=2,p=1$...
VAULT_TOTP_SECRET=...

# Optional: sign-in with Google (redirect address in the Google console:
# https://vault.example.org/auth/google/callback)
#VAULT_GOOGLE_CLIENT_ID=...
#VAULT_GOOGLE_CLIENT_SECRET=...
#VAULT_ALLOWED_EMAIL=...

# Folders or files to hide, besides .obsidian and .trash (the default).
# A value replaces the default list, so name the two dot-folders too.
#VAULT_EXCLUDE=Private, Logs/raw, .obsidian, .trash

# First run only: serve the vault but refuse every change.
VAULT_READ_ONLY=1
```

In a systemd `EnvironmentFile` the `$` characters of the hash are taken
literally; do not put quotes around the value.

The file can also be filled in with the settings editor instead of by
hand: `sudo vaultd config /etc/svitok/env`. Name the file: as root the
editor refuses to pick one, since its default would be root's own
`~/.config/svitok/env`, which the service does not read. It edits the
file in place, keeps the comments, checks the configuration the way the
server does at start and leaves the file with mode 0600 and the owner it
had. The unit keeps reading the file through `EnvironmentFile=`; `vaultd
-c` is not needed there.

After a save the editor asks "Restart svitok.service now? [y/N]" and, on
`y`, restarts the service and shows whether it is running and the last
lines of its log (not tried on production: the development VM has no
root). It finds the service by its `EnvironmentFile=`; if it says that
no service or several read the file, pass the name: `sudo vaultd config
--unit svitok /etc/svitok/env`. A new one-time code secret (`g` on that
line) is shown with its QR code: add it to the authenticator app before
answering `y`, or the next sign-in fails.

### 3. systemd unit

`/etc/systemd/system/svitok.service`:

```ini
[Unit]
Description=Svitok, web UI for the vault
After=network.target

[Service]
User=vault
Group=vault
EnvironmentFile=/etc/svitok/env
ExecStart=/usr/local/bin/vaultd
Restart=on-failure
RestartSec=3

# The process can write to the vault and its own two directories, nothing else.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/home/vault/vault /home/vault/svitok
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
MemoryDenyWriteExecute=true
CapabilityBoundingSet=
SystemCallArchitectures=native
MemoryMax=256M
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

**`ReadWritePaths` and the safety store.** `ProtectSystem=strict` makes
every `ReadWritePaths` entry a mount point of its own, and the kernel
refuses to rename or hard-link a file from one mount point into another
(`EXDEV`, "invalid cross-device link"), although both are on one disk.
With the two entries above the vault and the safety store are in two
mounts. Builds up to `52f434c` could not move anything into the store
then: every save went through, answered "refused (internal)" and left the
replaced version next to the note as `.svitok-<random>.tmp`.

From the build with the copy fallback on, the two narrow entries work:
the server copies into the store instead of renaming, and says so once at
start:

```
level=WARN msg="the safety store is in another mount point than the vault: files cannot be renamed into it and are copied instead; ..."
```

That line is expected with this unit. What the copy costs is in
DESIGN.md, "Known limits", 11: late writes are noticed only while the
process lives, and a folder delete copies the folder. To have renames
instead, give the service one writable mount that holds both
directories, and take back what it should not write:

```ini
ReadWritePaths=/home/vault
ReadOnlyPaths=/home/vault/.ssh /home/vault/.config ...
```

The `ReadOnlyPaths` list has to be kept by hand, which is why the narrow
entries are the default here. Whichever is used, check after the first
save that `find <vault> -name '.svitok-*'` prints nothing; files of that
name left by an older build are moved to the store at the next start.

The other hardening options above have not been tried: the development VM
has no root access, and a user-level `systemd-run` there does not apply
`ProtectSystem`, so the two-mount case is covered by tests that fake the
refusal, not by a run under systemd. If the service fails to start with a permission error, remove
them one at a time, starting with `MemoryDenyWriteExecute` and
`RestrictNamespaces`; `User`, `NoNewPrivileges`, `ProtectSystem` and
`ReadWritePaths` are the ones that matter.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now svitok
journalctl -u svitok -n 20      # expect: listening ... readOnly=true
curl -s http://127.0.0.1:3000/api/auth/methods -H 'Host: vault.example.org'
```

### 4. Reverse proxy

With Caddy (certificates are obtained and renewed automatically):

```
vault.example.org {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
}
```

Caddy passes the original `Host`, appends the client address to
`X-Forwarded-For` (used for the sign-in rate limit) and streams
`text/event-stream` responses without buffering. With nginx the same three
things have to be configured by hand (`proxy_set_header Host $host`,
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`,
`proxy_buffering off` and a long `proxy_read_timeout` for `/api/events`).

Nothing may be published before this step works over HTTPS with a sign-in:
`vaultd` cannot be reached from outside on its own, and must not be made
reachable by any other means (no port forwarding, no `LISTEN_ADDR` change).

### 5. Read-only trial, at least one day

With `VAULT_READ_ONLY=1`, use the site normally from a laptop and a
phone while the other programs write to the vault as usual. Check:

- sign-in works, a wrong code is refused, the excluded folders
  (`.obsidian`, `.trash` and whatever `VAULT_EXCLUDE` names) are neither
  in the tree nor in search results;
- notes changed from the phone through Obsidian appear in the open page
  within seconds;
- `journalctl -u svitok` shows no errors;
- the logs of the other writers (`ob sync`, if used) show nothing new;
- `find /home/vault/vault -name '.svitok-*'` prints nothing, and
  the safety directory holds only `journal.jsonl`.

### 6. Enable editing

Remove `VAULT_READ_ONLY=1`, `sudo systemctl restart svitok`. First
edits: a scratch note created for the purpose. Edit it in the browser,
confirm the change reaches Obsidian on the phone; edit it on the phone,
confirm it reaches the browser. Then edit both sides at once and confirm
the browser merges or shows the conflict view.

### 7. Push on write (optional, not tried)

Only together with the periodic sync (see "Periodic sync with Google
Drive" below); without it the cloud folder is not a copy of the vault and
nothing should be pushed there. The design is in DESIGN.md, "Push on
write". Written from rclone's documentation: it was developed against a
stand-in for rclone and without a Google Drive, so every step here is
unverified. Do the checks below first.

**Things to verify with the real rclone, before `VAULT_PUSH_REMOTE` is
set.** Items 1 and 2 between two local directories, 3 and 4 against the
real cloud storage in a scratch folder:

1. *bisync and out-of-band uploads.* After the server uploads a file, the
   next bisync run sees it changed on both sides with identical content.
   Confirm that this is resolved as "no change" and produces no conflict
   copy. In the same setup confirm the two cases the push rules rest on:
   "deleted on one side, changed on the other" copies the changed file
   back, and "deleted on both sides" is accepted silently.
2. *rclone's temp files in the vault.* When bisync writes into the vault,
   the local backend may create partial files next to the target. Find
   the real name pattern; until it is among the hidden scratch-file
   patterns, such a file shows up in the tree for the moment it exists.
3. *Unicode names.* macOS can hand back NFD names, Linux keeps bytes.
   Check what the desktop client of the cloud storage uploads for a name
   containing «й» and what rclone then writes on Linux. If the two forms
   can coexist as two files, do not enable the push.
4. *Hash of a file in the cloud.* The server asks for MD5 (`rclone lsjson
   --files-only --hash --hash-type md5`); confirm the backend returns it.
   Confirm that `rcat` to an existing path updates that file (same file,
   a new revision) and does not create a second file with the same name,
   which Google Drive allows, and that `deletefile` moves the file to the
   trash instead of removing it for good.

1. A remote of its own, in a config file of its own. `vaultd` must not use
   the main `remote:` remote: that is the whole Drive, with everything
   else that is kept there.

   ```sh
   sudo -u vault rclone config --config /home/vault/svitok/rclone.conf
   # new remote: name vaultpush, type drive, its own authorisation,
   # root_folder_id = the ID of the folder Vault
   chmod 600 /home/vault/svitok/rclone.conf
   sudo -u vault rclone --config /home/vault/svitok/rclone.conf lsjson --files-only --hash --hash-type md5 vaultpush: | head
   ```

   The last command is the one `vaultd` runs; it must list the notes in
   the vault's top folder with an `md5` for each. `root_folder_id` keeps a
   wrong path from reaching anything else on the Drive. It does not limit
   the token itself, which is valid for the whole Drive.

2. `/etc/svitok/env`:

   ```sh
   VAULT_PUSH_REMOTE=vaultpush:
   VAULT_RCLONE=/usr/bin/rclone
   VAULT_RCLONE_CONFIG=/home/vault/svitok/rclone.conf
   ```

3. The unit. rclone rewrites its config file when it refreshes the access
   token; `/home/vault/svitok` is already in `ReadWritePaths`, so
   nothing is added there. Add one line, so that the service cannot read
   the main rclone config with the token for the whole Drive:

   ```ini
   InaccessiblePaths=/home/vault/.config/rclone
   ```

   rclone runs inside the service's cgroup: its memory counts against
   `MemoryMax=256M`. Watch `systemctl status svitok` during the first
   uploads and raise the limit if rclone is killed. If rclone complains
   about its cache directory (`~/.cache/rclone` is read-only for the unit),
   point it elsewhere with `RCLONE_CACHE_DIR`; note that `vaultd` passes
   only `PATH` and `HOME` to rclone, so this has to go into the rclone
   config or be reported back as a change needed in `vaultd`.

4. Restart and check: `journalctl -u svitok -n 5` shows `push=true`.
   Save a note in the web UI; within about 15 s the log has
   `msg=push path=… state=done`, the editor shows "In the cloud", and the
   file in Drive has the new content and **one** copy of the name. Then
   delete that test note in the web UI and confirm it is in Drive's trash,
   not gone for good.

To turn it off: remove `VAULT_PUSH_REMOTE` and restart. Nothing else
depends on it.

## Periodic sync with Google Drive (cron, not tried)

The two-way sync between the vault and its folder in Google Drive. It
is the safety net of the push on write: it carries the edits made on
other machines and by other programs, and whatever a push dropped. It is not part of `vaultd` and runs
whether or not the web UI does; step 7 above must not be enabled before
this works.

Written from rclone's documentation (rclone.org/bisync, /drive,
/filtering) without running anything. The documentation pages do not state which version they
describe, so compare every flag below with `rclone bisync --help` on the
installed version before the first run, and try the whole setup between
two local directories first.

### What gets installed

| Thing | Where | Notes |
|---|---|---|
| Wrapper script | `/home/vault/vault-sync/bisync.sh` | One bisync run, one line in the run log |
| Filter rules | `/home/vault/vault-sync/filters.txt` | Changing it requires a `--resync` run |
| Run log | `/home/vault/vault-sync/runs.log` | One line per run; the watchdog reads it |
| rclone log | `/home/vault/vault-sync/rclone.log` | Details of each run; rotate it |
| Local backup dir | `/home/vault/vault-sync/backup` | What bisync overwrote or deleted in the vault |
| Drive backup dir | `remote:Vault-bisync-backup` | What bisync overwrote or deleted in Drive |
| bisync state | `~/.cache/rclone/bisync` | rclone's listings and lock file. Do not delete |

Nothing is installed inside the vault except one marker file,
`.rclone-test` (see below). Both backup dirs are outside the synced paths
on purpose: a backup dir inside a synced path has to be excluded by a
filter rule, or bisync refuses to run.

### 1. Before the first run

1. Fresh backup of the vault, as in the pre-flight checklist.
2. The `remote:` remote uses its own Google API client ID. rclone's shared
   client ID is being retired during 2026 according to the Drive page; a
   job that runs unattended every minute must not depend on it.
3. No duplicate names in the Drive folder (Drive allows two files with one
   name; bisync does not cope with them):

   ```sh
   rclone dedupe --dry-run remote:Vault
   ```

4. Marker files for `--check-access`. With them, a run aborts when either
   side does not look like the vault (empty mount, wrong folder ID, Drive
   listing that came back empty) instead of treating every note as
   deleted. The name is dot-prefixed, so the web UI hides it.

   ```sh
   rclone touch /home/vault/vault/.rclone-test
   rclone copyto /home/vault/vault/.rclone-test remote:Vault/.rclone-test
   ```

### 2. Filter rules

`/home/vault/vault-sync/filters.txt`:

```
# Changing this file requires a run with --resync.
# One space after "-". No inline comments.
- /.obsidian/workspace*.json
- /.trash/**
- .svitok-*.tmp
- *.tmp
- *.tmp.*
- .state.*
- *.partial
```

The first two are Obsidian's UI state, which changes constantly, and the
trash. The
next four are the temp files of the vault's other writers, as listed in
the table at the top of `DESIGN.md`; bisync must not carry a half-written
file to Drive. `*.partial` is a guess at rclone's own temp name and has to
be replaced with the real pattern (item 2 of "Things to verify" in step
7 above). Everything else is synced, whatever `VAULT_EXCLUDE` hides in the
web UI included.

The patterns are derived from the filtering rules, not copied from a
documented example. Check what they match before use:

```sh
rclone lsf -R --filter-from /home/vault/vault-sync/filters.txt /home/vault/vault | grep -E 'workspace|\.trash|\.tmp' # expect nothing
```

### 3. Wrapper script

`/home/vault/vault-sync/bisync.sh` (mode 0755, owner `vault`):

```sh
#!/bin/sh
# One bisync run. Appends one line to runs.log: start, end, exit code, result.
DIR=/home/vault/vault-sync
VAULT=/home/vault/vault
REMOTE=remote:Vault

start=$(date -Is)
/usr/bin/rclone bisync "$VAULT" "$REMOTE" \
    --filters-file "$DIR/filters.txt" \
    --check-access --check-filename .rclone-test \
    --max-delete 5 \
    --resilient --recover --max-lock 2m \
    --conflict-resolve none \
    --backup-dir1 "$DIR/backup" \
    --backup-dir2 remote:Vault-bisync-backup \
    --create-empty-src-dirs \
    --drive-skip-gdocs \
    --log-file "$DIR/rclone.log" --log-level INFO \
    "$@"
code=$?

case $code in
    0) result=ok ;;
    7) result=needs-resync ;;
    *) result=failed ;;
esac
echo "$start $(date -Is) $code $result" >> "$DIR/runs.log"
exit $code
```

What the flags are for:

- `--max-delete 5`: a **percentage**, not a count (default 50). If more
  than 5 % of the files on one side have gone, the run stops instead of
  deleting them on the other. Folder deletes in the web UI or a large
  clean-up in Obsidian can trip it; the watchdog then reports, and one run
  with `--force` lets it through after the owner has looked.
- `--resilient`, `--recover`: an interrupted run or a minor error is
  retried by the next run instead of demanding a manual `--resync`.
- `--max-lock 2m`: bisync keeps its own lock file in
  `~/.cache/rclone/bisync`; without this flag a lock left by a killed run
  never expires and every later run is refused. Two minutes is the
  minimum rclone accepts.
- `--conflict-resolve none`: the default, written out. When both sides
  changed a note, both versions are kept as `<name>.conflict1` and
  `<name>.conflict2` and neither wins. The watchdog reports them.
  Never set `--conflict-loser delete`.
- `--backup-dir1`, `--backup-dir2`: every file a run overwrites or deletes
  is moved there first. Each must be on the same remote as its side.
- `--create-empty-src-dirs`: a folder created in the web UI or on another
  machine reaches the other side while still empty. Turning this flag on or off
  later requires a `--resync`.
- `--drive-skip-gdocs`: Google Docs have no size and no checksum and
  cannot be synced as files; a Google Doc dropped into the folder by
  accident is ignored.
- No `--inplace`: with it rclone writes into the note itself, and the web
  UI or Obsidian could read half of a file. Without it rclone writes a
  temp file and renames.
- Comparison is the default, size and modification time. `ob sync` sets
  modification times from its server (see `DESIGN.md`); if that makes
  bisync see changes that are not there, add `--compare
  size,modtime,checksum` and do a `--resync`.

Exit codes: 0 success; 1 a failed run that the next one may repair; 2 a
usage error; 7 a critical error after which bisync refuses to run until a
`--resync`.

### 4. First run

A `--resync` run makes both sides the union of the two: nothing is
deleted, and where a file differs, the vault's copy (the first path) wins.
So do it when the Drive folder is either empty or a fresh copy of the
vault, and with the other writers quiet.

```sh
/home/vault/vault-sync/bisync.sh --resync --dry-run -v   # read rclone.log: what would be copied where
/home/vault/vault-sync/bisync.sh --resync
/home/vault/vault-sync/bisync.sh                         # an ordinary run; expect no changes
```

Then one change in each direction by hand (a scratch note edited in the
vault, another edited in Drive), a run after each, and a look at both
sides and at the backup dirs.

### 5. Cron

`crontab -e` as `vault`:

```
* * * * * flock -n /home/vault/vault-sync/cron.lock /home/vault/vault-sync/bisync.sh >/dev/null 2>&1
```

`flock -n` makes a run that finds the previous one still going exit at
once without touching rclone. bisync's own lock would stop it too, but
with an error and a line in the log every minute.

Measure how long runs take (`runs.log` has start and end). Drive lists
and uploads slowly and limits request rates; if runs regularly take more
than a minute, report it to the owner rather than silently changing the
schedule.

Log rotation, `/etc/logrotate.d/vault-sync`:

```
/home/vault/vault-sync/rclone.log /home/vault/vault-sync/runs.log {
    weekly
    rotate 8
    compress
    missingok
    notifempty
    copytruncate
    su vault vault
}
```

Backup dirs are not cleaned by rclone. Daily, from the same crontab,
with the safety store's retention of 7 days:

```
17 4 * * * find /home/vault/vault-sync/backup -type f -mtime +7 -delete; rclone delete --min-age 7d remote:Vault-bisync-backup >/dev/null 2>&1
```

### 6. Watchdog

`/home/vault/vault-sync/watchdog.sh`, every 10 minutes from cron. It
says nothing while everything works. `notify` is whatever command sends
a message to the owner (mail, a chat bot); it is not defined here.

```sh
#!/bin/sh
DIR=/home/vault/vault-sync
VAULT=/home/vault/vault

last_ok=$(grep ' ok$' "$DIR/runs.log" | tail -1 | cut -d' ' -f2)
if [ -z "$last_ok" ] || [ $(( $(date +%s) - $(date -d "$last_ok" +%s) )) -gt 3600 ]; then
    notify "vault sync: no successful run since ${last_ok:-ever}"
fi
if tail -1 "$DIR/runs.log" | grep -q ' needs-resync$'; then
    notify "vault sync: bisync stopped and needs --resync"
fi
if tail -200 "$DIR/rclone.log" | grep -qi 'max-delete'; then
    notify "vault sync: a run was stopped by --max-delete"
fi
conflicts=$(find "$VAULT" -name '*.conflict[0-9]*' -not -path '*/.trash/*' | head -20)
[ -n "$conflicts" ] && notify "vault sync: conflict copies: $conflicts"
```

As written it repeats the same alert every 10 minutes until the cause is
gone; keep a stamp file per alert if once is enough. The log text matched
for `--max-delete` is a guess: stop a test run on that limit and take the
real wording from `rclone.log`.

`--resync` is never run automatically. After exit code 7: read
`rclone.log`, fix the cause, compare both sides with the daily check
below, then `bisync.sh --resync` by hand.

### 7. Daily check

```
41 4 * * * /home/vault/vault-sync/check.sh
```

```sh
#!/bin/sh
DIR=/home/vault/vault-sync
out=$(/usr/bin/rclone check /home/vault/vault remote:Vault \
    --filter-from "$DIR/filters.txt" --drive-skip-gdocs --combined - 2>/dev/null | grep -v '^=')
[ -n "$out" ] && notify "vault sync: daily check found differences:
$out"
```

`rclone check` compares sizes and MD5 (Drive has an MD5 for every file).
A note edited in the minute before the check shows up as a difference; if
that produces false alarms, run the check twice a few minutes apart and
report only paths present in both results.

### Turning it off

Remove the three crontab lines. The vault and the Drive folder stay as
they are; `~/.cache/rclone/bisync` can stay too, a later start then
continues from it (after a long pause, start with `--resync`).

## Rollback

```sh
sudo systemctl disable --now svitok
```

That is the whole rollback: the vault needs no cleanup, because nothing
lives in it. To remove everything: delete the unit file, the binary,
`/etc/svitok`, the site block in the proxy, and
`/home/vault/svitok` (after checking the safety store holds nothing
wanted).

If a note looks wrong after an edit through the web UI, its previous
version is in `/home/vault/svitok/safety` for 7 days:
`journal.jsonl` there lists every displaced file with its path, time and
reason.

## Sessions

A session lives 7 days (`VAULT_SESSION_IDLE`) from its last use; every
use moves the end, with no limit counted from sign-in. A stolen cookie
therefore works for as long as it is used, and these are the ways to end
sessions:

| What | Ends | Restart needed |
|---|---|---|
| "Sign out" in the app | that session | no |
| "Sign out on all devices" in the app | every session | no |
| `sudo vaultd sessions revoke-all /etc/svitok/env` | every session | no |
| `sudo vaultd config /etc/svitok/env`, `o`, `E`, `y` | every session | no |
| a new password, one-time code secret or allowed Google account (`vaultd config`) | every session | yes: it happens when the server starts with the new settings, which the editor offers right after the save |

```sh
sudo vaultd sessions /etc/svitok/env              # how many are open, when last used, from where
sudo vaultd sessions revoke-all /etc/svitok/env   # end them all
```

The running server honours `revoke-all` without a restart: every session
gets `401` at its next request, and open tabs and installed apps go to
the sign-in screen within a few seconds, saying that the session ended.
Signing in again works at once. A device with the offline mode on that
was away hears of it when it next reaches the server: its copy is
removed, its unsent changes stay and are sent after the next sign-in.

The command reads `VAULT_STATE_DIR` (`/home/vault/svitok/state`)
from the settings file and writes one file there, `revoked.json`; it
never touches `sessions.json`, which only the server writes. Run as
root, it gives `revoked.json` to the owner of the state folder
(`vault`), mode 0600, so the service can read it and a later run can
replace it; if that is not possible it writes nothing and says so. It
follows no symbolic link anywhere on the path to the state folder or in
it (the folder belongs to `vault`, and root must not be led elsewhere):
name the real folder in `VAULT_STATE_DIR`. When the server is not
running, the file is read at its next start. The command reads the
settings file only, not the shell's environment, and works with a
settings file that would not start the server, and with a damaged
`sessions.json` or `revoked.json` (it then cannot say how many it ended).
A `revoked.json` the server cannot read ends every session started
before the file was written.

The command fails, and says that nothing was ended, when the state
folder named in the settings file does not exist or is not an absolute
path: the file would land where no server looks. That is also the case
when the unit sets `VAULT_STATE_DIR` in `Environment=` instead of the
settings file; keep it in the file. If the command cannot write its file
at all (for example something else sits under the name `revoked.json`),
the fallback is `sudo systemctl stop svitok`, delete
`/home/vault/svitok/state/sessions.json`, start it again; that also
resets the record of the last one-time code used.

Two things to know about the sliding lifetime. A tab or installed app
left open keeps its session for as long as its event stream gets
reopened at least once a week (a server restart, a network change, the
phone waking), with nobody touching it; a lost or shared device is a
case for `revoke-all`, not for waiting. And "Sign out on all devices"
is recorded in `sessions.json`: if that write fails (disk full), the
server logs `cannot save the sessions` and writes again at the next
request; a restart before that brings the sessions back.

Upgrading from a build with `VAULT_SESSION_MAX`: the variable is gone. If
`/etc/svitok/env` still sets it, the server starts and logs a warning
(`settings: VAULT_SESSION_MAX is set: ... ignored`); delete the line, or
let `vaultd config` drop it at its next save. Sessions open at the upgrade
stay open: the first request more than an hour after its last recorded
use sends their cookie again with the new lifetime. The first start
records a fingerprint of the credentials in `sessions.json` without
ending sessions; from then on a change of credentials ends them. If the
password or secret is changed in the same step as this upgrade, the old
sessions are therefore kept: run `sudo vaultd sessions revoke-all
/etc/svitok/env` after the restart.

## Upgrades

`git pull`, `make release`, `sudo install` over the old binary, `sudo
systemctl restart svitok`. Sessions survive a restart. Keep the previous binary as
`/usr/local/bin/vaultd.prev` to go back. Read `CHANGELOG.md` for the
builds in between first: it lists what has to be done by hand.

**The default of `VAULT_EXCLUDE` is now `.obsidian, .trash`.** Earlier
builds hid two more folders when the variable was not set, named after
one particular vault. An installation that has folders to hide must name
them in `/etc/svitok/env` **before** the new binary is started, or they
become ordinary folders: shown in the tree and in search, copied to the
devices with the offline mode on, editable and deletable, and pushed
when push on write is on. Nothing in the log says which list is in force:

```sh
VAULT_EXCLUDE=Private, Logs/raw, .obsidian, .trash
```

A value replaces the default list (dot-names are hidden whatever it
holds). After the restart, check that the folders are in neither the tree
nor the search results. If the new binary did run without the list, set
it and restart: a device with the offline mode on drops its copies of
those folders at its next sync with the server (read from the code, not
tried). An installation that already sets `VAULT_EXCLUDE` needs no
change.

Open tabs do not have to be closed first. A tab loaded from the previous
build is refused by the new server (`stale_client`) and shows "This page
is out of date" with a reload button at its next request: when it
reconnects after the restart, or at the next save; a tab asleep in the
background, when it wakes. `journalctl -u svitok | grep "stale page refused"` shows them.
A note edited in such a tab is still saved (also when the tab is closed
or the phone locked right after the restart), so an upgrade while
somebody is typing does not cost them the text; everything else from
that tab is refused until it is reloaded. The banner also has a button
that copies the note's text.

This holds for upgrades from a build that has the banner. A tab loaded
from an older build does not know the answer: one from the build just
before keeps working (it is compatible), one from before the rename is
refused and shows only a generic error, as described below.

After a reload the browser has the new frontend: `index.html` is served
`no-cache` and is always fetched again, and scripts and styles have
content hashes in their names. iOS may bring a page back from memory
without loading it; then it is the stale tab above and shows the banner.
Not tried on a real iPhone.

### Devices with the offline mode on

A device where "Available offline" was switched on runs a service worker
(`/sw.js`) and keeps the page and a copy of the vault (DESIGN.md,
"Offline"). What that changes for an upgrade:

- Page loads still ask the server first, so after an upgrade the device
  gets the new page as soon as it reloads with a connection. The browser
  fetches `/sw.js` again on that load (it is served `no-cache`) and
  installs the new worker with the new build's files.
- A device that starts without a connection runs the build it has. When
  the connection returns its saves are served (the stale-page exception),
  everything else gets the banner.
- From the build that marks the attachment cache (DESIGN.md, "Offline",
  the service worker): the new worker keeps and answers attachments only
  from a cache the new page has marked. The page marks it when it comes
  on screen, also without a connection, and what the cache already holds
  stays. A page of the previous build that is still open after the new
  worker took over shows attachments only with a connection until it is
  reloaded. On a device with the switch off, the first page start
  removes attachments and note text that earlier builds could leave
  there.
- Nothing has to be configured in the proxy: `/sw.js` and
  `/manifest.json` are static files of the frontend, public like the
  rest of it. The proxy must not add caching to `/sw.js`.
- The first sync of a device downloads every visible file, four requests
  at a time: every text file through `GET /api/file`, everything that is
  not a note also through `GET /api/raw`. The server reads a file whole
  to answer, so with `MemoryMax=256M` keep in mind that four attachments
  of the 16 MiB the client fetches at most are in memory at once.
- **Before rolling back** to a build older than the offline mode, turn
  the switch off on every device. The older frontend has no switch, the
  older server answers `/sw.js` with the page (so the worker is never
  replaced or removed), and the copy stays on the device.
- A service worker needs HTTPS. On plain HTTP other than `127.0.0.1` the
  switch is not shown.

### An installation made under the old name, vault-webui

The project was called vault-webui until November 2026, and an existing
installation has that name in its paths. The binary does not care what
they are called, so there are two ways:

- Leave the paths alone. Only pull, build and restart. Everything keeps
  working with `/etc/vault-webui`, `/home/vault/vault-webui` and
  `vault-webui.service`; read those names wherever this file says
  `svitok`.
- Or move them, with the service stopped:

  ```sh
  sudo systemctl disable --now vault-webui
  sudo mv /etc/vault-webui /etc/svitok
  sudo mv /home/vault/vault-webui /home/vault/svitok
  sudo mv /etc/systemd/system/vault-webui.service /etc/systemd/system/svitok.service
  sudo sed -i 's#/home/vault/vault-webui#/home/vault/svitok#g; s#/etc/vault-webui#/etc/svitok#g' /etc/svitok/env /etc/systemd/system/svitok.service
  sudo systemctl daemon-reload && sudo systemctl enable --now svitok
  ```

  The safety store and the session file move with the directory; they
  stay on the same filesystem as the vault. Check `ReadWritePaths` and
  `EnvironmentFile` in the unit afterwards. The `sed` only touches the
  two paths: a domain in `VAULT_PUBLIC_URL` that contains the old name
  stays as it is. The rclone config moves with the directory;
  `VAULT_RCLONE_CONFIG` is one of the rewritten paths.

Either way, the first build after the rename changes these things once:

- **Save and close every open tab of the site before the restart.** A tab
  loaded from the old build cannot talk to the new server: its session
  cookie is no longer read and its requests are refused, also the sign-in
  form's. It has to be reloaded, and a reload drops text that was not
  saved yet;
- the session cookie has a new name, so every device signs in again;
- the browser forgets the interface language, theme, view mode and which
  folders were open (they were stored under the old name);
- temp files are now `.svitok-<random>.tmp`. One left behind by a crash of
  the old binary (`.vwui-*.tmp`) is still found at start and moved to the
  safety store;
- a bisync filter file that already lists `.vwui-*.tmp` needs no change:
  `*.tmp` covers the new name, and editing the file would force a
  `--resync`.

The repository is now `github.com/ypeskov/svitok`; GitHub redirects the
old address, but `git remote set-url origin` is cleaner.

## Watching it

- `journalctl -u svitok | grep -i "late conflict"`: another program
  wrote to a note at the same instant as the web UI. Both versions exist;
  the line names the copy in the safety store. The browser also shows a
  banner. Expected to be rare (see DESIGN.md, known limits).
- `grep "sign-in failed"` and `"rate limited"`: somebody is guessing.
- Size of the safety directory.

## To decide before starting

1. The domain name the site will have.
2. `uname -m` and `uname -r` on the server.
3. Is there already a web server on ports 80/443? If yes, which one, so
   that the site is added to it instead of installing Caddy.
4. Password, Google, or both. For Google an OAuth client has to be created
   in the Google Cloud console.
5. Which folders, besides `.obsidian` and `.trash`, the web UI must not
   show (`VAULT_EXCLUDE`).
