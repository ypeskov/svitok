# svitok

A small self-hosted server that lets one person read and edit an Obsidian
vault from a browser, next to Obsidian Sync and other programs that write to
the same files.

Status: all four milestones done (concurrency core, browser UI,
authentication, deployment plan). Not deployed anywhere yet: see
[DEPLOY.md](DEPLOY.md).

What the UI does: folder tree, `index.md` as the folder page, an editor
(CodeMirror 6) in two flavours, plain text and live preview, with a
formatting toolbar; reading view; side-by-side view; wikilinks with
Obsidian's resolution rules, embedded notes, `%%comments%%` (hidden in
the reading view, dimmed in the editor), `#tags` and the `tags` property
as links that search for the tag, `==highlights==`, footnotes, foldable
callouts, image sizes (`|100`, `|100x145`), tables that keep short values
on one line and turn into cards on a narrow page, full-text search,
quick switcher (Ctrl+K); tabs for several open notes ("+", Ctrl-click, kept
per device; each remembers its place and its view, so one note can be
read in one tab and edited in another); clickable checkboxes (a checked item moves to the
top of the checked ones; in the reading view the checked items of a list
fold into one row, "Checked: 12", opened by a click and remembered per
note on the device); create / rename / move / delete for notes and
folders, with links in other notes updated when something moves; autosave,
automatic three-way merge with a conflict view when it cannot merge, live
updates when other programs change the vault (a picture shown in a note
is replaced when its file is); a picture or a PDF opened as a file is
shown in the page (a PDF page by page, with zoom, also on a phone and
without the server); optional upload of saved
notes to a cloud folder through rclone; optionally, per device, a copy of
the vault in the browser so that the app (installable as a PWA) starts,
reads, searches, edits, creates and deletes notes without the server and
sends the changes when it is back. English, Russian, Ukrainian;
light and dark; desktop and phone layouts; optional full-width text.

## Requirements

- Linux 5.6+ (uses `openat2` and `renameat2`), ext4 or another filesystem
  that supports `RENAME_EXCHANGE`
- Go 1.27 and Node.js 22.13+ to build
- Python 3 for the fixture generator and the stress test's external writers

## Build and run

```sh
make build                                          # frontend into web/dist, then bin/vaultd (embeds it)

python3 tools/make_fixture.py ~/vault-work/fx      # a synthetic vault to play with

VAULT_ROOT=~/vault-work/fx \
VAULT_SAFETY_DIR=~/vault-work/fx-safety \
VAULT_DEV_TOKEN=$(openssl rand -hex 24) \
bin/vaultd
```

Open http://127.0.0.1:3000 and sign in with the token. For frontend work,
`cd web && npm run dev` serves the UI on port 5173 and proxies `/api` to the
server.

### Settings

Every setting is a variable. The server takes them from its environment,
from a settings file, or from both:

```sh
bin/vaultd config [--unit NAME] [FILE]   # edit the settings file in the terminal
bin/vaultd -c FILE                       # run the server with it
```

`vaultd config` is a full-screen form over all the variables below, with
the default of each, a line of help, and a check of the whole
configuration against the rules the server applies at start. It types the
password into a hash, generates the one-time code secret and the
development token (`g`), shows stored secrets masked in the list (a
secret being typed is visible, a password is not), and writes the file
with mode 0600. Without `FILE` it edits `~/.config/svitok/env`; as root
it insists on a `FILE`, because under `sudo` that default is
`/root/.config/svitok/env`, which no service reads (on a server:
`sudo vaultd config /etc/svitok/env`). A file
inside the vault, or inside any folder that has `.obsidian` in it, is
refused, by the editor and by `vaultd -c`. A configuration the server
would not start with is saved only on a second `s`. If another program
changed the file while the editor was open, the editor does not save over
it. The server reads the file when it starts: restart it after a change.

Keys:

| Key | In the list | While typing a value |
|---|---|---|
| `↑` `↓` (`k` `j`), `PgUp` `PgDn`, `Home` `End` | move | `←` `→` `Home` `End` move in the text |
| `Enter` | edit the setting; `Read-only`: switch it (also `Space`); `Password`: type the new one twice | accept |
| `x` or `Delete` | back to the default (remove the variable) | `Delete`, `Backspace` erase; `Ctrl-U` clears; an empty value is the default |
| `g` | generate: on `One-time code secret` a new TOTP secret, shown with its QR code; on `Development token` a new token. Nothing on other settings | |
| `s` or `Ctrl-S` | save | |
| `q`, `Esc`, `Ctrl-C` | quit; with unsaved changes: `s` save and quit, `d` discard, `Esc` back | `Esc` cancels |

After `g` on the one-time code secret, the screen shows the secret, the
`otpauth://` address and the address as a QR code drawn with half-block
characters, to scan with the phone straight from the terminal, also over
SSH. The code needs a window of about 50 by 40 characters; in a smaller
one the screen says so instead of drawing half a code. `vaultd new-totp`
prints the same code when its output is a terminal.

Run as root on a machine with systemd, the editor offers to restart the
service after a save: "Restart svitok.service now? [y/N]". On `y` it runs
`systemctl restart`, waits three seconds and shows whether the service
is running and the last lines of its log. The service is found from the
file: it is the one unit whose `EnvironmentFile=` is this file. With no
such unit, or several, nothing is offered and the message says what to
do; `--unit NAME` names the service instead. No restart is offered after
a save over a failed check (the second `s`): the server would not start.
If the one-time code secret is new, the question says that the
authenticator app must get it before the restart. Not as root, or
without systemd, there is no question, only the note that a restart is
needed.

The file has one `NAME=value` per line, in the format of a systemd
`EnvironmentFile`, so the same file serves `vaultd -c` and a unit: `#`
comments, optional single or double quotes around a value, no `$`
expansion, no values that span lines. The editor keeps comments and
variables it does not know. With `-c`, a variable that is set in the
environment, even to nothing, wins over the file: an exported empty
`VAULT_EXCLUDE` hides nothing, an empty `VAULT_PUBLIC_URL` turns the
public-URL protections off. Without `-c` no file is read.

| Variable | Default | Meaning |
|---|---|---|
| `VAULT_ROOT` | required | The vault directory |
| `VAULT_SAFETY_DIR` | required | Where displaced versions go. Outside the vault, same filesystem. In another mount point of that filesystem (two `ReadWritePaths` entries of a systemd unit) files are copied there instead of renamed, and the server says so at start |
| `VAULT_STATE_DIR` | required, except with the dev token | Where sessions are kept. Outside the vault |
| `LISTEN_ADDR` | `127.0.0.1:3000` | Must be a loopback address; anything else is refused |
| `VAULT_PUBLIC_URL` | | `https://host` the reverse proxy publishes the server under. Turns on Secure cookies, HSTS and the Host check |
| `VAULT_EXCLUDE` | `.obsidian, .trash` | Comma- or newline-separated folders or files hidden from the UI and refused by the API, for example `Private, Logs/raw, .obsidian, .trash`. A value replaces the default list. Set but empty: nothing is hidden beyond dot-names and `*.tmp` (the editor never writes that; clearing the field there goes back to the default) |
| `VAULT_READ_ONLY` | | `1`: serve the vault but refuse every change (for a trial run) |
| `VAULT_RESCAN` | `30s` | Period of the full rescan |
| `VAULT_RETENTION` | `168h` | How long displaced versions are kept |
| `VAULT_SESSION_IDLE` | `168h` | A session ends this long after its last use; every request moves the end, and there is no limit counted from sign-in. `VAULT_SESSION_MAX` is gone: a file that still sets it starts the server with a warning, and `vaultd config` drops it at the next save |
| `VAULT_PUSH_REMOTE` | | rclone remote that holds the vault in the cloud, e.g. `vaultpush:`. Set: a saved note is uploaded there a few seconds later (see DESIGN.md, "Push on write"). Unset: off |
| `VAULT_RCLONE` / `VAULT_RCLONE_CONFIG` | `rclone` from `PATH` / rclone's default | The rclone binary and its config file |
| `VAULT_PUSH_DELAY` / `VAULT_PUSH_MAX_DELAY` | `10s` / `60s` | Upload this long after the last save of a note / at the latest this long after the first save not yet uploaded |

### Signing in

At least one of these must be configured; any configured one is enough to
get in.

| Way | Variables |
|---|---|
| Password and one-time code | `VAULT_PASSWORD_HASH`, `VAULT_TOTP_SECRET` |
| Google account | `VAULT_GOOGLE_CLIENT_ID`, `VAULT_GOOGLE_CLIENT_SECRET`, `VAULT_ALLOWED_EMAIL`, and `VAULT_PUBLIC_URL` |
| Development token | `VAULT_DEV_TOKEN` (≥ 24 characters). Refused together with `VAULT_PUBLIC_URL` |

```sh
bin/vaultd hash-password      # reads the password from standard input, prints VAULT_PASSWORD_HASH
bin/vaultd new-totp           # prints VAULT_TOTP_SECRET and an otpauth:// address for the authenticator app
```

`vaultd config` does both from its form. Both print the one-time code
secret as a QR code as well (see Settings).

#### Sessions

A session lives `VAULT_SESSION_IDLE` (a week) from its last use, and every
request moves the end, the event stream and the offline sync included:
whoever opens the app at least once a week never signs in again. The end
is moved, and the cookie sent again with the new lifetime, at most once an
hour per session, so requests do not each write the state file.

```sh
bin/vaultd sessions [FILE]              # list the open sessions: signed in, last used, ends, method, address, browser
bin/vaultd sessions revoke-all [FILE]   # end every session, from the server, without a browser
```

`FILE` is the settings file, found as for `vaultd config`; only
`VAULT_STATE_DIR` and `VAULT_SESSION_IDLE` are read from it, and not from
the environment. The path to the state folder must not go through a
symbolic link. A running
server honours `revoke-all` at once, no restart: each session gets `401`
at its next request, and open tabs (their event stream ends with the
session) go to the sign-in screen, which says that the session ended
and keeps saying so, across reloads, until somebody signs in there again.
`vaultd config` has the same as a screen: `o`, then `E` and `y`.

What else ends sessions: signing out ends the one session; "Sign out on
all devices" ends all; a new password, one-time code secret or allowed
Google account ends all at the next start of the server.

For Google: create an OAuth client of type "Web application" in the Google
Cloud console with the redirect address `<VAULT_PUBLIC_URL>/auth/google/callback`.
Only the account whose verified e-mail equals `VAULT_ALLOWED_EMAIL` gets in.

The server speaks plain HTTP on loopback and expects a reverse proxy on the
same machine to terminate TLS and to append the client address to
`X-Forwarded-For`.

Dot-prefixed names and `*.tmp` files are always hidden, whatever
`VAULT_EXCLUDE` says.

From another machine, through an SSH tunnel:

```sh
ssh -L 3000:localhost:3000 user@host
```

### Offline mode

"Available offline" at the bottom of the sidebar, per device, off by
default. It needs HTTPS (or `127.0.0.1`) and a browser with service
workers, IndexedDB and Web Locks; where one is missing the switch is not
shown. On, the browser downloads the whole visible vault and keeps it
current, **not encrypted**; signing out or turning the switch off removes
it. Without the server you can read, search, edit, create and delete
notes; renaming, moving and folders need the server. Changes wait in the
sidebar ("Not sent to the server yet") and go out when the server
answers again, each as an ordinary save against the version it was based
on; what cannot be merged opens in the conflict view. How it works and
what it cannot do: DESIGN.md, "Offline" and known limits 13 to 25.

To install: the browser's "Install app" (Chrome, Edge) or "Add to Home
Screen" (Safari, Android Chrome). Installing does not turn the switch on.

## API

Requests carry the session cookie set at sign-in, plus the header
`X-Requested-With: svitok` on anything that is not a `GET`. In
development, `Authorization: Bearer <VAULT_DEV_TOKEN>` also works.

The frontend also sends `X-Svitok-Build`, the build id the server wrote
into the page (`<meta name="svitok-build">`). A request with another id,
or with another value of `X-Requested-With`, comes from a tab loaded
before an upgrade and gets `409` with `{"error": "stale_client"}`; the
page then asks to be reloaded. The exception is `PUT /api/file` from
another build, which is served, with `X-Svitok-Stale: 1` in the answer,
so that text typed around an upgrade is not lost. Requests with an
`Authorization` header, and requests with neither of the two headers,
are not checked.

| Request | Purpose |
|---|---|
| `GET /api/auth/methods` | Which ways of signing in are configured |
| `POST /api/login` `{password, code}` or `{token}` | Sign in |
| `GET /auth/google/start`, `/auth/google/callback` | Sign in with Google |
| `POST /api/logout`, `POST /api/logout-all` | Sign out here / on every device |
| `GET /api/tree` | Every visible file and folder. `?hashes=1`: each file also carries the content hash the watcher last saw, where that record still matches the file's size and mtime. A hint for a client that keeps a copy of the vault, not a version: the version is what `GET /api/file` returns |
| `GET /api/file?path=` | Content and version of a text file (`&meta=1`: version only, any file) |
| `PUT /api/file` `{path, content, base}` | Save. `base` is the hash from `GET`; `""` creates a new file. Answers with the new version whenever the note is on disk, also if the replaced version could not be moved to the safety store (that is logged) |
| `DELETE /api/file` `{path, base}` | Delete |
| `POST /api/rename` `{from, to, base}` | Rename or move a file (version-checked) or a folder |
| `DELETE /api/folder` `{path, entries}` | Delete a folder, if it still holds exactly `entries` visible items |
| `GET /api/links` | Wikilink targets of every note (used to repair links after a move) |
| `POST /api/mkdir` `{path}` | Create a folder |
| `GET /api/raw?path=` | A file's bytes, for images and downloads (sandboxed). The page adds `v=`, which the server ignores: a new address for a changed file |
| `GET /api/search?q=` | Full-text search |
| `GET /api/backlinks?path=` | Wikilinks pointing at a file name (not those inside `%%comments%%`). The page does not show them at present |
| `GET /api/events` | Server-Sent Events: `change`, `late-conflict`, `push-state`; `session-ended` just before the stream closes because its session ended |
| `GET /api/push-state?path=` | Whether the note's last saved version has reached the cloud (`pending`, `done`, `deferred`, `failed`; empty when unknown or push is off) |

A save, delete or rename against a version that is no longer on disk gets
`409` with `{"error": "conflict", "current": {...}}` (or `"deleted": true`)
and changes nothing.

## Tests

```sh
make test          # go vet, Go tests with the race detector, type check, frontend unit tests
make e2e           # browser tests (Playwright) against the real binary: desktop and phone
E2E_WEBKIT=1 make e2e   # also on WebKit (iOS Safari's engine); needs `sudo npx playwright install-deps webkit` once

# Acceptance test 0 at full scale, on a real filesystem (/tmp is tmpfs here)
ACCEPT_DIR=/path/on/ext4 make accept
```

The browser tests generate their own vaults, check every result on disk
byte for byte, and write screenshots to `web/e2e/shots/`. `make e2e`
builds the frontend first when there is no build yet (a fresh clone) or a
file under `web/` is newer than the last one, and installs the npm
packages when `web/package-lock.json` changed. The browsers themselves
are installed once with `cd web && npx playwright install chromium`.

They run in `E2E_WORKERS` parallel workers (default 4; a full run takes
about 3 minutes). Each worker has three servers of its own: worker `i`
listens on ports `E2E_PORT + 3i` to `+ 3i + 2` (`E2E_PORT` defaults to
3210) and keeps its vaults in `E2E_DIR` (default `~/.cache/svitok-e2e`),
with `-w<i>` added for `i > 0`. Set the number of workers with
`E2E_WORKERS`, not `--workers`: a worker without servers of its own stops
with an error. Inside a worker tests run one at a time and a spec file is
never split between workers.

Sign-ins on the password server take one-time codes from
`web/e2e/totp.ts`. It hands out the earliest code the server still
accepts, so three codes go through at once, then one per 30-second step.
With fewer workers the password and session tests share one server and
wait for those steps (with `E2E_WORKERS=1` the two files take about
3 minutes).

Two runs at the same time (an author and a reviewer, say) must not share
ports, directories or the results folder:

```sh
cd web && E2E_PORT=3310 E2E_DIR=~/.cache/svitok-e2e-b E2E_RESULTS=e2e/.results-b npx playwright test
```

The settings editor is tested without a terminal: the tests press keys on
its model and read the screen it renders and the file it writes. The part
that talks to a real terminal (`internal/setup/term.go`: raw mode, reading
keys, redrawing) has no automated test. The restart offer is tested with
a stand-in for systemd; the code that calls `systemctl` and `journalctl`
is tested only for how it reads their output, and a real restart was
never run (the development VM has no root). The QR code is read back in
the tests by an independent decoder, a Go port of ZXing; it was not
scanned with a phone.

The offline mode is tested at two levels. Its logic (the copy, the
outbox, the sender, the draft of the open note, the search port) runs
in the unit tests against in-memory storage and a stand-in server with
the real server's answers. `web/e2e/offline.spec.ts` runs the real thing
in Chromium against the real binary: it cuts the browser's network,
works, restores it and compares the files on disk. IndexedDB and the
service worker are covered only there. One thing the simulated network
loss does not stop is the save a closing page sends on its way out; the
tests account for it. `web/e2e/pdf.spec.ts` draws PDFs it writes itself
and reads the colours back from the canvases. `web/public/*.png` are drawn from `favicon.svg` by
`node web/tools/make-icons.mjs` and committed.

Push on write is tested without rclone: `tools/fake_rclone.py` stands in
for it and a directory plays the cloud. The tests show what the server
asks rclone to do, not how rclone or Google Drive behave.

What the stress test does and what its rules mean is in
[DESIGN.md](DESIGN.md), together with the concurrency model and its known
limits.

## Milestones

0. Stack comparison — done (custom Go server; SilverBullet and code-server
   were tested on the fixture vault and rejected)
1. Concurrency core and acceptance test 0 — done
2. Editor UI (React, TypeScript, Vite, Tailwind, CodeMirror 6) — done
3. Authentication and hardening — done
4. Production deployment plan — written ([DEPLOY.md](DEPLOY.md)), not executed

## Not done yet

- Sessions can be ended one at a time only from the browser that holds
  one (sign out); from the server it is all of them (`vaultd sessions
  revoke-all`).
- In live preview, tables, images and embeds are shown as their source
  text; the reading view renders them.
- Links written as `[text](Note.md)` are followed and resolved, but only
  wikilinks are rewritten when a note moves.
- Embeds are one level deep: an embed inside an embedded note stays a link.
- A PDF is a row of pictures of its pages: no selecting or searching
  its text, no links or forms inside it, no password prompt, and
  `![[a.pdf]]` in a note is a link to it, not the document itself
  (`DESIGN.md`, limit 32).
- Offline mode: renaming, moving and folder operations are not queued;
  the local copy is not encrypted; nothing is sent while the app is
  closed. Not tried on a real phone. The copy of an attachment can stay
  behind the file; a sign-out or switch-off can leave a file behind for
  a moment; after the switch was turned off and on again without a
  reload the app does not start without the server (`DESIGN.md`, limits
  28 to 30).

## Licence

MIT, see [LICENSE](LICENSE). The built frontend contains its libraries,
among them pdf.js (Apache-2.0) with its JBIG2 and JPEG 2000 decoders.
What an existing installation has to do at an
upgrade is in [CHANGELOG.md](CHANGELOG.md).
