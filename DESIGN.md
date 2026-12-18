# Design: concurrency model and its limits

The vault is edited by several independent programs at once: Obsidian Sync
(`ob sync`), cron scripts, an assistant bot, and this web UI. None of them
knows about the others and none can be changed to cooperate. This document
describes how the web UI avoids destroying their work, what it can and cannot
guarantee, and how that is tested.

## What the other writers do

Established from the production server (source of `obsidian-headless` 0.0.8
and the bot's scripts), not assumed:

| Writer | How it writes |
|---|---|
| `ob sync` | `writeFile(path)` in place (open with truncate, same inode, no temp file), then `utimes` sets **mtime from the sync server** |
| `ob sync`, conflict | renames the local file to `<name> (Conflicted copy).md` |
| Bot: lists, state files | temp file + `os.replace` (`<file>.tmp`, `.state.XXXX`, `.gdrive-index-XXXX.tmp`) |
| Bot: `index.md`, dashboards, briefings | `open(..., "w")` in place |
| Claude Code Write/Edit | temp file + rename |

Consequences:

- **mtime is not a version.** It can move backwards. The version of a file is
  the SHA-256 of its content; size, mtime and ctime are only used as a cheap
  "did anything happen" filter.
- **A file can be read half-written.** An in-place writer leaves it empty or
  truncated for a moment.
- Names matching `*.tmp`, `*.tmp.*` and anything dot-prefixed are other
  tools' scratch files and are never shown.

## Principles

1. **The disk is the source of truth.** The server holds no note content
   between requests. A browser with the offline mode on holds a copy of
   the notes; that copy is a cache, and nothing it holds is written
   anywhere except through a save that names the version it replaces
   (see "Offline"). The watcher keeps a path → hash map only to tell
   "changed" from "unchanged"; the same hashes are sent to a client that
   asks for them (`GET /api/tree?hashes=1`), for the same purpose and
   with the same lag as the event stream. No request is ever checked
   against that map.
2. **Every mutation carries the version it is based on.** Save, delete and
   rename send the content hash the client last saw; the server refuses if
   the disk differs. "Keep mine" in the conflict view is an ordinary save
   against the version shown there, not a force flag.
3. **Nothing this server removes from the vault is unlinked directly.** It
   is moved to the *safety store*, a directory outside the vault on the same
   filesystem, and deleted from there after a retention period.

## The save path

```
Save(path, base, content):
  lock(path)                         # serialises this server's own saves
  cur = read(path)
  if hash(cur) != base        -> 409 conflict (with cur)
  tmp = write ".svitok-<rand>.tmp" next to the file; fchmod(mode of cur); fsync
  if stat(path) != stat at read time:
      re-read; if hash != base -> unlink tmp; 409 conflict
  renameat2(tmp, path, RENAME_EXCHANGE)      # atomic swap
  old = read(tmp)                    # tmp now names the inode we displaced
  if hash(old) == base:
      move tmp -> safety store ("replaced"); fsync(dir); 200
  else:
      rollback; 409 conflict
```

The point of `RENAME_EXCHANGE` instead of the usual rename-over: after the
swap, the displaced inode is in our hands. A check-then-rename implementation
cannot know what it destroyed if another writer slipped in between the check
and the rename. Here that question is always answerable, and the answer
decides whether the save stands.

New files are created with `RENAME_NOREPLACE`, which fails atomically if the
name exists. Delete moves the file aside first and verifies the moved inode.
Rename keeps the inode, so it cannot lose content; it checks the version
before and reports the version after.

### Folders

A folder has no version. Renaming or moving one is a single
`renameat2(RENAME_NOREPLACE)`: every file keeps its inode, so nothing can be
lost, whatever is being written inside at that moment. It is refused if the
folder contains excluded paths, because the exclusion list is written in
terms of paths and the move would take them out from under it.

Deleting a folder removes many notes without a version check of each, so it
is guarded differently:

- the request carries the number of entries the user saw in the
  confirmation; if the folder holds a different number by then, nothing
  happens;
- a folder holding anything the UI does not show (excluded paths,
  dot-files, other programs' temp files) is refused outright;
- the folder is not unlinked but moved whole into the safety store, in one
  step, and stays there for the full retention period.

When a note or folder moves, links in other notes that would stop leading
to the same note are rewritten in the browser, each note through an ordinary
version-checked save; a note that changes at that moment is skipped and
reported.

All syscalls are relative to a directory descriptor obtained with
`openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)`, so a path cannot leave the
vault or pass through a symlink, even if one is swapped in mid-request.

### Rollback

When the displaced inode X is not the base version, our content N is at the
path and has to come out again:

1. X is hard-linked into the safety store and the event is reported (below).
2. `RENAME_EXCHANGE` again: X returns to the path. A writer that was writing
   X in place keeps writing the same inode and finishes normally.
3. If what comes back is not our untouched N (a third writer replaced or
   modified it while it was at the path), that third version is newer and is
   swapped back in.

### The safety store

Every displaced inode lands here with a reason: `replaced`, `deleted`,
`rolledback`, `exposed`, `orphan`. Each one is re-hashed after 1 s, 5 s and
30 s. If its content changed, a writer that had opened it before the swap
wrote into it afterwards: that is a **late conflict**. Late conflicts are
pushed to connected clients over the event stream, logged, and the file is
kept for the full retention period.

Retention: 7 days (`VAULT_RETENTION`), except `deleted`, which is purged
after 60 s because the owner asked for hard deletes. The store must be on
the same filesystem as the vault (checked at startup) and outside it.

#### When the store is in another mount point

The same filesystem is not enough for `rename(2)`: it also refuses to
cross a mount boundary (`EXDEV`), and so does `link(2)`. systemd's
`ProtectSystem=strict` turns every `ReadWritePaths` entry into a mount
point of its own, so a unit that lists the vault and the store as two
entries has such a boundary between them. The first production
installation ran that way: every save went through and then failed to
move the replaced version.

The server does not need the rename. Where it fails with `EXDEV`, the
displaced file is copied instead (`internal/vault/copy.go`):

1. copy to a dot-name inside the store (`.incoming-*`), `fsync`;
2. rename to the final name inside the store, `fsync` the store;
3. only then unlink the source.

A crash before step 3 leaves both; the source is one of this server's
temp files and is adopted at the next start, so the worst case is a second
copy. Unfinished `.incoming-*` copies are removed at start.

A copy is not the displaced inode, so the re-checks cannot read the file
in the store. The server keeps the displaced inode open for the 30 s and
re-hashes that; what a late writer put into it is copied to the store as
`<id>-late` and reported the same way.

The exposed version of a rolled-back save is copied instead of
hard-linked. That copy is only what the file held at that moment, so
where the rollback then has to take the file out of the vault (the note
was deleted or replaced meanwhile) it does not unlink it: the file is
adopted like any displaced one, copied again and watched. A deleted
folder leaves its name in one step (a rename inside the vault to a
dot-name), is copied from there, and only files that are still exactly
what was copied (same inode and times, same content read again) are
removed. Files that changed or appeared during the copy stay in the vault
under that dot-name, which is logged, and are moved to the store at the
next start. If the copy fails the folder goes back under its name.

At start the server compares the mount ids of the two directories
(`statx`, no write) and logs one warning line if they differ. Limits of
this mode are under "Known limits", 11.

#### When moving to the store fails

If the note was saved but the replaced version could not be put into the
store (store not writable, disk full), the save is still answered as a
success with the new version: the note is on disk, and an error would
leave the editor with a stale base and make the user save again. The
replaced version stays next to the note under its temp name, hidden like
every dot-file, and is adopted at the next start; the server logs
`done, but not cleanly`. A delete in the same situation is undone (the
file goes back under its name) and answered as an error; only if another
file took the name in that instant does the delete stand, with the file
left under its temp name and the same log line. A rollback that cannot
hand a pushed-aside version to the store leaves it under its temp name
too.

What this state costs until the store works again and the server is
restarted:

- the browser shows nothing; the log line is the only signal, one per
  save, and every such save leaves one more copy of the note in the vault;
- the leftover is not re-checked, so a late write into it is kept but not
  reported;
- the folder holding it cannot be deleted from the UI (`protected`),
  because it contains a file the UI does not show;
- acceptance rule 1 holds in a weaker form: the replaced version exists,
  but in the vault, not in the store;
- if the store still refuses files at the next start, the server does not
  start (`orphaned temp file ...`), as before this change.

Temp files found at startup (after a crash) are moved to the store as
`orphan`, never deleted: after a crash between the swap and the rollback
such a file can hold somebody's version of a note. This covers
`.vwui-*.tmp` as well, the name these files had before the project was
renamed.

## Reading

`GET` reads straight from disk. If the file's ctime is younger than 30 ms or
it changed during the read, the read is retried up to three times (10, 20,
40 ms). This narrows the half-written window; it does not close it.

## Watching

inotify on every visible folder plus a full rescan every 30 s. Per-file
events are debounced (80 ms) and compared by hash, so a rewrite with
identical content is not a change. Any folder-level event triggers a rescan
instead of trying to interpret the burst. Clients receive `change` and
`late-conflict` events over Server-Sent Events; a client with no local edits
reloads, a client with local edits shows the conflict banner.

## In the browser

The logic lives in `web/src/doc.ts` (one open note) and has no UI code, so
it is tested without a browser.

- **Autosave** fires 1.2 s after the last keystroke (at least every 8 s
  while typing), on Ctrl+S, when the tab is hidden and before leaving a
  note. It is the same `PUT` with the same version token as any other save.
- **When the disk changes under an open note** (a watcher event, or a save
  answered with 409), the client fetches the disk version and (with the
  offline mode on, a disk version that is this editor's own earlier
  save is taken as the new base instead; see "Offline"):
  - no local edits: shows the disk version;
  - local edits: runs a three-way line merge of *mine* and *disk* against
    the version the edits were based on. If the two sides touched different
    lines, the merged text replaces the editor content and is saved against
    the disk version (a notice says so). The replaced disk version goes to
    the safety store like any other.
  - if both sides changed the same lines: nothing is saved. The conflict
    view shows my text (with the non-overlapping disk changes applied)
    against the disk version, with three ways out: take disk, keep mine,
    or save what is in the view after accepting or reverting individual
    differences or editing by hand. "Keep mine" and "save" are ordinary
    saves against the disk version that was shown; if the disk moves again
    they conflict again.
- **Deleted on disk**: a note without local edits closes; with local edits
  the user chooses between restoring it with their text (a create, which
  fails if the note has reappeared) and discarding.
- **Bytes.** The editor is given the file's own line separator: CRLF if
  every line break is CRLF, otherwise LF with any stray CR kept as a
  character. A test checks that every sample goes through the editor
  unchanged, and the editor refuses to edit if a file ever does not. The
  merge and the checkbox logic work on lines with their terminators
  attached. Nothing reformats: frontmatter, tabs and trailing spaces are
  just text.
- **Rendering.** markdown-it with HTML enabled, then DOMPurify. Remote
  images are replaced by links and the Content-Security-Policy allows no
  other origin, so opening a note never contacts a third party. Files from
  the vault are served with `Content-Security-Policy: sandbox`. A PDF is
  not handed to the browser's viewer (a phone has none inside a page,
  and that policy would stop it): the page fetches its bytes from
  `/api/raw` like any attachment and pdf.js draws the pages on canvases
  (`web/src/components/PdfView.tsx`, loaded when a PDF is opened). The
  server's headers are the same as before: pdf.js runs without
  WebAssembly, which the page's policy does not allow, and takes its
  JBIG2 and JPEG 2000 decoders as scripts from `/pdfjs/` on this origin
  (`web/tools/pdf-plugin.mjs`). A file named `.pdf` is never opened as
  text, whatever its bytes are. The
  sanitiser drops every `id` (a note could otherwise clobber the page's
  globals), so footnotes link to each other through `data-footnote*`
  attributes and the reading view scrolls by those.
- **Links** are resolved in the browser against the file list, in
  Obsidian's order: exact path, path relative to the note, then any file
  whose path ends with the target; among several, the note's own folder
  first, then the shortest path. The server only pre-filters backlinks by
  file name. The page shows no list of backlinks and no properties block
  at present: of the frontmatter the reading view shows the tags only.
  `/api/backlinks` and its offline twin stay, without a caller in the page.
- **Live preview** is the same editor with decorations: markup the cursor
  is not on is hidden or drawn as what it means. The document is not
  touched; a test feeds it every awkward fragment and checks that. A click
  on a checkbox goes through the same function as in the reading view.
- **Checked tasks are folded** in the reading view
  (`web/src/lib/taskFold.ts`): in each run of consecutive task items of
  one list the open items are shown first, then one row with the number
  of checked ones, then, if the row is open, the checked items. This is
  done on the rendered tree only: the text and the order of its lines are
  not touched, and a checkbox keeps the line it was drawn from. A nested
  list is inside its parent item and moves with it; it is folded on its
  own. Folded is the default. The open rows are kept on the device
  (`web/src/folds.ts`, `localStorage`, `svitok.taskFolds`, at most 200
  notes) under the path of the note, the text of the heading above the
  list and the number of the run under it, and go on sign-out with the
  tabs. A renamed note or heading starts folded again. Embedded notes and
  the editor are not folded. The browser's search in the page does not
  find a folded item.
- **Search** scans the files on every query (about 60 ms for 470 notes);
  no index is kept.
- **Tags** (`#tag`, `#area/sub`, the `tags` property) are recognised by
  one function (`web/src/lib/obsidian/tags.ts`) for the reading view and live
  preview: `#` after whitespace or at the line start, up to whitespace or
  punctuation, not only digits, not in code or comments. A click opens
  the search with `#tag`. Search is plain substring search, so `#area`
  also finds `#area/sub` (as Obsidian's tag search does) but also
  `#areas` (which Obsidian's does not); there is no tag index.
- **Comments** (`%%…%%`) follow one set of rules everywhere
  (`web/src/lib/obsidian/comments.ts`, and `internal/search/comments.go` for the
  server; both pass the cases in `internal/search/testdata/comments.json`):
  a comment starts at `%%` outside code and frontmatter and ends after
  the next `%%`, wherever that is; unclosed, it runs to the end of the
  note. The reading view cuts comments out before parsing, keeping their
  line breaks, so a checkbox after a comment still knows its line; a
  checked item is not moved within a list that a comment opens or closes
  inside, so that nothing is carried into a comment or out of one. The
  editor shows them dimmed in both flavours, and live preview draws
  nothing inside them as markup. As in Obsidian, search finds the text
  of a comment and backlinks do not count a link inside one. Unlike
  Obsidian, moving a note still rewrites links inside comments: a link
  kept in a comment (such as a data section a script reads) stays valid.
- **Pictures** are files of their own, and a page keeps showing the
  picture it once loaded from an address, whatever the file has become
  (the answer itself is `no-store`, like every answer under `/api/`). So
  the address names the version of the file: `/api/raw?path=…&v=…`. The
  server does not read `v`. It is put together in the store
  (`rawVersions`) for every file that is not a note, from the time and
  the length the file list gives, plus the start of the content hash of
  the last `change` event for that file (a file replaced by one of the
  same time and length). A `change` event for a picture therefore
  fetches the file list again, and the new address appears once, with
  the list: the reading view (embedded notes included) and a picture
  opened as a file draw themselves from it. A picture that did not
  change keeps its address and is not fetched again. The list is also
  fetched after every reconnect, which covers a picture that changed
  while the stream was down, unless it kept its time and length (limit
  27). With the vault kept on the device, the service worker may answer
  from its copy when the server does not, and the page cannot see that
  in the answer; the worker tells the page, which gives the file a new
  address with the list that follows the next `hello`. The page does
  not reconnect for it: while the stream works and the picture's
  request does not, that would repeat without end.

- **Tables in the reading view.** The note's text may break inside a word
  (`overflow-wrap: anywhere`), and a table sized by its content takes that
  as leave to squeeze any column down to one letter. So the renderer
  (`classTableColumns` in `web/src/lib/markdown.ts`, a sanitiser hook, so
  it counts the text that is shown) classes every column by its longest
  cell, header included: up to 16 characters is `col-short` and never
  wraps, over 60 is `col-long`. A table with one header row, no merged
  cells, a long column in the last place only and at least two columns
  before it is also marked `table-stack`. On a note narrower than 40rem
  (a container query on `.md`, so a phone and the preview half of the
  split view alike) such a table is drawn as cards: the first column, if
  it is not short, as the title, the columns in between in one row with
  their header as a label (`data-label`; the header row is hidden), the
  long text under them at full width. Other tables stay tables and scroll
  sideways inside themselves when they do not fit. The thresholds are
  counted in characters, not measured, so a column of 17 narrow letters
  wraps where one of 16 wide ones does not.

## Tabs

Several notes can be open at once, in a tab bar above the note
(`web/src/tabs.ts`, `web/src/components/TabBar.tsx`), the way Obsidian has
them: "+" opens a new tab on the vault root, a click switches, × or the
middle button closes, Ctrl/Cmd-click on a link, a file in the tree or a
quick-switcher result opens it in a new tab, and so does "Open in new tab"
in a file's menu.

- **A tab is an address, not an open note.** Only the active tab's note is
  loaded. There is still exactly one `DocController`, one autosave and one
  leave guard at a time, so nothing in the save path, the merge or the
  offline drafts knows about tabs. Switching tabs is an ordinary
  navigation: the note being left is saved first, and if it cannot be left
  (a conflict to resolve), the tab does not change. Closing the active tab
  is a switch to its neighbour followed by the removal.
- **The address bar is the active tab's.** A navigation inside the page
  changes the active tab; the other tabs keep theirs.
- **History entries carry their tab** (`history.state.tab`), so Back and
  Forward return to the tab an entry was made in. An entry of a tab closed
  since is shown in the current tab.
- **The list is kept on the device** (`localStorage`, `svitok.tabs`, at
  most 30 tabs) and comes back after a reload. A page opened at an address
  from outside (a bookmark, a typed address) shows the tab that already
  has that address, or adds one; the stored tabs are not overwritten. The
  installed app, which always starts at `/`, goes to the tab it was left
  on. Signing out, or a 401, removes the list.
- **Renames and deletes made from this page** move or close the tabs on
  the files concerned.
- **A tab comes back where it was left** (`web/src/tabView.ts`): the
  scroll offset of the reading view, the first line the editor showed,
  the cursor, and whether the user was typing (the editor then takes the
  keyboard again). Each tab also keeps its own view (edit, live, read);
  a new tab starts in the one chosen last. So the same note can be open
  in two tabs, one reading its top and one editing its end: there is
  still one text and one editor, and what is typed in one tab is what
  the other shows. All of this is in memory only.

## Push on write

Optional (`VAULT_PUSH_REMOTE`), off by default. The background: the
vault is kept in step with a cloud folder by
a periodic two-way sync that runs outside this server (`rclone bisync`
from cron). That sync is the safety net and carries everything. Push on
write only shortens the wait for edits made here: a few seconds after a
save, this server uploads that one note itself.

It lives in `internal/push`, as a wrapper around the vault that the HTTP
handlers call instead of the vault. `internal/vault` and the save path are
not changed by it, and a save answers before anything is uploaded.

```
Saved(path, version, base):          # after a successful save
  queue[path] = {want: version, base: MD5 of the content the save replaced}
  # one entry per path; a later save replaces `want` and keeps `base`

worker (one upload at a time), for an entry that has been quiet for
VAULT_PUSH_DELAY (10 s), or is VAULT_PUSH_MAX_DELAY (60 s) old:
  content = read(path)               # the vault's normal, retrying read
  if hash(content) != want    -> deferred   # another writer got there first
  r = remote state of path           # rclone lsjson of the parent folder
  if r == MD5(content)        -> done       # already there
  if r != base                -> deferred   # the cloud holds something else
  upload content (rclone rcat) -> done; on failure retry after 5 s, 30 s,
                                  2 min, 10 min, then failed
```

- **The delay.** Autosave fires every 8 s while typing, so a delay shorter
  than that would upload every autosave. 10 s of quiet means one upload when
  the typing stops; the 60 s ceiling keeps a long uninterrupted session
  from never uploading.
- **Uploads are conditional**, like every other mutation (principle 2).
  `rcat` replaces whatever the cloud holds. If an edit from another device
  has reached the cloud but not yet this server, an unconditional upload
  would overwrite it, and the periodic sync would then see identical
  content on both sides and report nothing. So the upload happens only if
  the cloud still holds exactly what the save replaced (or nothing, for a
  new note). Otherwise the note is left to the periodic sync, which sees
  two different sides and keeps both.
- **The base is established without touching the save path.** A save
  succeeds only if the disk holds the version the client named, so the
  wrapper reads the file just before the save; if that content has the
  named hash, it is the content being replaced. If it does not, the base
  is unknown and nothing is uploaded.
- **What goes up is what was verified.** The bytes are read through the
  vault and must hash to the saved version; a file that an in-place writer
  is half-way through is never uploaded.
- **Renames, deletes and folder operations are not pushed**, with one
  exception. An upload changes the cloud behind the periodic sync's back.
  If the note is deleted or renamed here before the next sync run has seen
  that upload, the sync finds "deleted here, changed there", lets the change
  win, and brings the note back. So the pusher remembers for 10 minutes
  what it uploaded; a delete or rename (of the file, or of a folder holding
  it) first drops the queued upload and stops one in flight, then, once the
  local operation has succeeded, removes the copy from the cloud if, and
  only if, it is still exactly what this server uploaded (`rclone
  deletefile`, which on Google Drive moves it to the trash). A renamed note
  is queued under its new name. A path this server did not upload recently
  is never touched in the cloud, and neither is a copy that was already
  there when this server came to upload the same content. A rename onto
  the same name, which the vault answers with success, moves nothing and
  does nothing in the cloud. If the delete or rename is refused, the queue
  is put back as it was.
- **Several saves, one of them skipped.** If an upload does not happen
  (deferred, failed, or the file had already changed again), the cloud
  still holds what it held. The next save of that note may therefore go up
  if the cloud holds what *any* of the not-yet-uploaded saves replaced:
  either way the cloud copy is an ancestor of the new content and nobody
  changed it there. An upload that was attempted and reported an error
  may have arrived all the same, so its content counts as such an ancestor
  too. This is remembered until 10 minutes after the last attempt for that
  note.
- **What a delete undoes** is whatever the cloud may hold through this
  server's doing: the last upload that succeeded and, if a later one was
  cut short or failed, that one as well.
- **Retries keep their schedule.** Further saves of a note whose upload is
  waiting to be retried replace the content to send but do not bring the
  retry forward.
- **A folder name with two Unicode spellings** (й, ё: macOS stores them
  decomposed) that is not found in the cloud under the vault's spelling
  may exist there under the other one; a note inside it is then never
  treated as absent, because the upload would create a twin folder. Such
  notes are left to the periodic sync.
- **The remote must exist.** Before the first upload the remote's root is
  listed once. A mistyped remote would otherwise look like "every note is
  absent" and new notes would be uploaded into a folder rclone creates on
  the spot.
- **Never pushed:** excluded paths, anything while `VAULT_READ_ONLY=1`.
- **A remote name this server cannot be sure about** (two entries with the
  same name, which Google Drive allows; the same name in another Unicode
  normalization form; no hash) counts as "something else": nothing is
  uploaded over or next to it.
- **The queue is in memory.** A restart drops it; the periodic sync
  carries what was queued.
- **rclone** is started with an argument list (no shell) and an
  environment of `PATH` and `HOME` only, with a 60 s limit per call.
- **States** are kept in memory for a day; a restart forgets them, and the
  editor then shows nothing until the next save.
- **In the browser** the state of the open note's saved version arrives
  over the event stream (`push-state`: `pending`, `done`, `deferred`,
  `failed`) and is shown next to the save status. It is shown only for the
  exact version in the editor. A failed or deferred upload is not a failed
  save and raises no dialog.

What the tests show and what they cannot: `internal/push` is tested
against an in-memory remote and against `tools/fake_rclone.py`, a stand-in
that implements the three rclone commands on a directory; the browser
tests use the same stand-in. One test file (`bisync_model_test.go`) models
the periodic sync's documented rules to show the two situations above with
and without the rules. None of this involves the real rclone or Google
Drive: the rclone command lines in `internal/push/remote.go` and the
behaviour of bisync have to be confirmed with the real rclone, as listed
in `DEPLOY.md`, step 7, "Things to verify".

## Offline

Optional, per device: the switch "Available offline" in the sidebar. Off
(the default) nothing below exists: no service worker, nothing stored,
and a save that cannot reach the server is the error it always was. On,
the device keeps a copy of the vault, the app starts without the server,
and what is changed meanwhile is sent when the server can be reached
again.

Sending is not a second way of writing. Every change made without the
server goes out as the request the editor would have made: `PUT
/api/file` or `DELETE /api/file` with the hash of the version the change
was based on. The server's save path is untouched and decides as always.
When the note has moved on, the answer carries the current version and
the three-way merge that already handles a change under an open note is
applied. The code is in `web/src/offline/` and, like `doc.ts`, has no UI
in it.

**What is kept on the device**

| Where | What | Removed |
|---|---|---|
| Service worker cache `svitok-shell-<version>` | The page and its scripts, styles and icons | Switch off |
| IndexedDB `svitok-mirror` | Text of every visible file up to 2 MiB (notes of any size) with the hash the server gave with that text; the file list | Sign-out, `401`, switch off |
| Service worker cache `svitok-raw` | `GET /api/raw` answers for every file that is not a note, up to 16 MiB each, stored as the server sent them, headers included | Sign-out, `401`, switch off |
| IndexedDB `svitok-outbox` | Changes not yet accepted by the server: per note, the text and the version (content and hash) it was based on | When sent or discarded; sign-out and switch off, after a confirmation |

Nothing is encrypted (the owner's decision); see the limits.

**The service worker** (`web/sw.template.js`; the build writes
`dist/sw.js` with the list of built files) is registered only while the
switch is on. Unregistering does not stop it at once: it goes on
answering the pages that are open until they are reloaded. So the
worker keeps attachments only in a `svitok-raw` cache that carries a
mark put there by the page, and never makes that cache or the mark
itself. The page makes them (`keepRaw` in `web/src/offline/shell.ts`)
at switch-on, when the app comes on screen with somebody signed in, and
before every full pass, and removes the cache at sign-out, at a `401`
and at switch-off; the sync's pruning uses the cache only if it is
marked, too.

**When nothing may be stored.** A tab may store something of the vault
from the moment the app is on screen with somebody signed in until the
copy is removed: a sign-out or the switch turned off, here or in
another tab, or a `401` answered to this tab. Every write to the mirror goes through one check of that
(`kept` in `web/src/offline/runtime.ts`), made before the write and
again after it, whoever asks and whenever the answer that is being
stored was asked for: an answer that arrives after a sign-out does not
put a note or the file list back on the device.

**Several tabs.** The switch belongs to the device and is read from it
at every write and every request of the sync, so turning it off in one
tab stops the others at once; when the `off` message arrives they also
close and remove the databases, in case they wrote last. A sign-out in
one tab removes the copy, and the others stop storing when the
`signout` message arrives; they remove nothing themselves, because a
tab that did not run for a while can get the message after somebody
signed in again. As a last line, a page that starts with the switch off, and a
sign-out or `401` with the switch off, remove a `svitok-raw` cache and
a `svitok-mirror` database if there are any (`sweep`): left by an
earlier build, whose worker did keep files after it was switched off,
or by a write that got past everything above. Unsent changes
(`svitok-outbox`) are never removed this way.

Page loads go to the network first and fall back to the
cached page after 3 s or on a network error, so an upgraded server
always delivers its own page and the build-id check keeps working.
Scripts and styles come from the cache. `/api/` and `/auth/` are not
intercepted, with one exception: `GET /api/raw` goes to the network,
keeps a copy of a complete `200` answer, and falls back to the copy when
the server gives no answer. The copy is named by the address without
its `v` (the version of the file, see "Pictures" above), so there is
one copy of a file whatever version the page asked for; a copy that an
earlier build stored under an address with `v` is removed by the next
full pass. A download (`download=1`) that went through the worker is
kept under its own address, as the download it is; without the server
a download is answered from that copy, and from the copy made for
showing when it has none. When the worker answers a page's picture
from the copy it tells the page (`raw-copy`), because the copy may be
older than the file. The copy is the stored `Response`, never
rebuilt, so a file from the vault keeps `Content-Security-Policy:
sandbox` offline too. The cached page is stored once, at install,
together with the scripts it names; the worker's version covers the
page, so a new build is a new worker.

**The copy** (`mirror.ts`) is compared with the server on every
(re)connect of the event stream through `GET /api/tree?hashes=1` and
follows single `change` events in between. A listed hash only decides
whether a file is fetched again. The hash stored with a note's text
always came from the server together with exactly that text (a read, a
save, a conflict answer), so a save based on the copy names a version the
server really had; if it is no longer current the save is refused like
any other. A file kept only as an attachment has no text in the copy and
carries the hash of the listing; deleting it offline names that hash,
and the server refuses the delete if the file is something else by then. Reads ask the server first and use the copy when it gives no
answer (network error, 502 to 504, no answer in 10 s), or at once when
the page already knows the server is away. Search and backlinks then run
in the browser over the copy; `search.ts` is a port of
`internal/search`, and both are tested against one file of queries and
answers (`internal/search/testdata/vectors.json`).

**The outbox** (`outbox.ts`) has one entry per note: `edit`, `create`
(a base with an empty hash, which is how the API creates) or `delete`.

- *The open note* (`drafts.ts`). While the editor is dirty its text and
  base are written to the outbox, 150 ms after the last change, and the
  status says "Saved on this device" only once that write has completed.
  The entry is removed when a save leaves the note clean. Opening a note
  that has an entry starts from the entry (`DocApi.draft`) and saves at
  once; from there on it is the ordinary flow of `doc.ts`. Leaving a note
  whose text is stored does not ask.
- *Everything else* (`sync.ts`) is sent after each reconnect, oldest
  first, one request per entry:

```
edit / create:
  PUT (text, base.hash)
    200                    -> entry removed
    409 conflict, current:
        current == text            -> entry removed (an earlier attempt arrived)
        current in entry.tried     -> base = current; again
        merge3(text, base, current) clean -> text = merged, base = current; again
        otherwise                  -> entry marked "conflict"; nothing written
    409 conflict, deleted          -> entry marked "conflict"
    404 for a create               -> mkdir of its folder once; again
    other 4xx                      -> entry marked "rejected" with the code
    no answer, 5xx, 401, 403, 429, stale_client, read_only
                                   -> the run stops; every entry stays
delete:
  DELETE (base.hash)
    204, 404, 409 deleted          -> entry removed
    409, current == base           -> kept (the 30 ms rule of limit 3); next run
    409, current != base           -> entry removed, reported: the note stays
```

  A "conflict" entry is listed in the sidebar and is not sent again;
  opening the note shows the usual conflict view, built from the entry's
  text and base, and the view has to be answered before leaving, as
  always. Nothing is merged by hand anywhere else. Changing an entry only
  if it is still the one that was looked at is a single IndexedDB
  transaction, so a discard in another tab cannot be undone by a request
  that was on its way.
- There is no read before the write. A page from an older build is
  refused on every `GET` but its save is served (see "Stale pages"), so
  unsent text gets out before the reload the banner asks for.

**A save whose answer was lost.** A save can reach the disk without the
browser learning of it: the connection drops after the request went out,
or it is the save a closing page makes with nobody to report to. If the
user then types on, the disk holds an earlier text of the same edit, and
a three-way merge of the two would report a conflict of the user with
themselves. So every text that was sent without an answer is remembered
in the entry (`tried`, the last three; a refusal removes it). When the
disk turns out to hold one of them, the editor's text is saved against
that version instead of merged (`DocApi.sentEarlier` in `doc.ts`, the
same rule in `sync.ts`). It is decided by content: if another writer put
exactly that text there, saving a continuation of it over it loses
nothing of theirs.

**Tabs.** Locks shared by all tabs of the origin (Web Locks API) decide
who does what. One tab holds `svitok-leader` for as long as it lives and
is the only one that updates the copy and sends the outbox. A tab with a
note open holds `svitok-doc:<path>`; it owns that note's entry, and the
sender skips a path whose lock is held. A second tab that opens the same
note does not get the lock and behaves as without the offline mode: no
stored text, the error banner, the question before leaving. The switch
is offered only in browsers that have these locks.

**Signing in and out.** If the server gives no answer at start and the
device holds a copy, the app opens from it; this is the one place where
content is shown without a session check, because there is nobody to
ask. A `401` empties the copy and the attachment cache and keeps the
outbox: a session ends after seven idle days, and a week without a
network must not cost the edits made in it. The sign-in page says how
many changes wait; they are sent after sign-in. Signing out, or turning
the switch off, with unsent changes asks first and then deletes them. A
sign-out the server could not be told about is repeated at the next
start that reaches it, unless somebody signed in again in between. Other
tabs of the browser are told and sign out too. A note that is open when
the copy is removed (sign-out, switch off) stops storing its text at
that moment.

**Online only.** Renaming, moving and every folder operation are not
queued; without the server the UI says so. A new note can only be made
in a folder that exists.

**Noticing the network.** The event stream used to be the only sign. A
stream can look open on a dead connection, so the page now also listens
to the browser's `online` and `offline` events, treats a request that
got no answer as "away", and opens a fresh stream on `online`, when the
page becomes visible again, and three seconds after such a request. The
`hello` of a new stream is what starts a sync.

## Access

The vault holds health records, finances and credentials, and the server is
meant to be reachable from the internet, so everything except the sign-in
page's own code requires a session.

- **Ways in.** A password (Argon2id) together with a TOTP code, or a Google
  account with one allowed, verified e-mail address. Either is sufficient.
  The password form does not say which of the two values was wrong. A TOTP
  code is accepted once; the last accepted time step is stored, so a code
  cannot be replayed even across a restart.
- **Google** uses the authorization code flow with PKCE, `state` and
  `nonce`; the per-attempt secrets live in a ten-minute cookie. The ID
  token comes straight from Google's token endpoint over TLS, in exchange
  for a code bound to this attempt and this client; as OpenID Connect Core
  3.1.3.7 allows for that case, its signature is not checked separately,
  its claims (issuer, audience, expiry, nonce, e-mail, e-mail verified)
  all are.
- **Guessing.** Five failed attempts per client address, then one more
  every 30 s; thirty across all addresses, then one every 10 s. While
  limited, credentials are not even looked at. One Argon2 computation runs
  at a time.
- **Sessions.** A random 256-bit id in a cookie that is `HttpOnly`,
  `SameSite=Strict`, and over HTTPS `Secure` with the `__Host-` prefix.
  The server stores only a hash of the id, in `VAULT_STATE_DIR` (mode
  0600), so sessions survive a restart and a leaked state file does not
  contain usable cookies. A session ends `VAULT_SESSION_IDLE` (7 days)
  after its last use, and every authenticated request is a use; there is
  no limit counted from sign-in (the owner's choice: a stolen cookie
  therefore lives for as long as it is used, see the ways to end
  sessions below). The end is moved at most once an hour per session
  (less for an idle time under a day): that writes the state file and
  sends the cookie again with `Max-Age` and `Expires` a full idle time
  ahead, so the browser keeps the cookie exactly as long as the server
  accepts it. An open event stream counts as a use when it is opened,
  not for as long as it stays open; a page left open reopens its stream
  after every restart or network change, so its session does not end by
  idling while that happens at least once a week.
- **Ending sessions.** Signing out ends one. "Sign out on all devices"
  ends all, in the server. `vaultd sessions revoke-all` ends all from
  the server's shell: it writes `revoked.json` next to `sessions.json`
  ("every session created up to T is over"), and the server checks that
  file (one `stat`) at every request and every five seconds for each open
  event stream, so it needs no restart and the two programs never write
  the same file. A revocation file that exists but cannot be read ends
  every session started before it was written (its mtime) rather than
  none; one that cannot even be checked (`stat` fails) ends the
  sessions there are at that moment, once. A state write that failed is
  repeated at the next use of any session. The command runs as root in a folder the service user owns, so
  it opens the folder with `openat2(RESOLVE_NO_SYMLINKS)` and does every
  write, `fchown` and rename through that descriptor. The state file holds
  a fingerprint (SHA-256) of the configured credentials; when a new
  password hash, one-time code secret, allowed Google account or dev
  token is found at start, every session ends. A state file from before
  the fingerprint keeps its sessions once and gets one.
- **Cross-site requests.** Every request with a session cookie must not be
  marked cross-site by the browser (`Sec-Fetch-Site`, `Origin`), and every
  state-changing one must carry a custom header, which a foreign page
  cannot send without a CORS preflight that is never answered. There is no
  CORS support at all.
- **Stale pages.** A tab left open across an upgrade runs the frontend of
  the old build against the server of the new one. The server writes a
  build id into `index.html` (a hash of that file, which names every
  script and style by a content hash); the page sends it back in
  `X-Svitok-Build` with every API request, and a request that carries
  another id gets `409 stale_client`, before authentication and before
  anything is read or written. The same answer goes to a page that sends
  the custom header with a value this server does not use, which covers
  pages older than the build id. The page then shows a banner with a
  reload button and a button that copies the note's text. One request of
  a stale page is still served: `PUT /api/file`, the save of a note,
  with the answer marked `X-Svitok-Stale: 1`. Refusing it would lose text
  typed around the upgrade whenever the tab is closed or put away before
  its owner saw the banner, because the save a page makes on its way out
  has nobody to report a refusal to. The save names the version it
  replaces and goes through every check an ordinary save does; if the
  save request itself ever changes incompatibly, this exception has to
  go in that release. This is not a security check: the id is public,
  sending the right one earns nothing, and a request the browser marks as
  cross-site still gets the plain 403. Requests that carry neither header
  (the event stream, images) and requests with an `Authorization` header
  (scripts) are not checked. Every build with
  a changed frontend makes open tabs stale, compatible or not: the server
  cannot tell which changes are compatible, and the failure this replaces
  looked like a wrong password.
- **Host.** With `VAULT_PUBLIC_URL` set, requests for any other `Host` get
  421. The server refuses to listen on a non-loopback address and refuses
  to start with the development token and a public URL together.
- **Headers.** A Content-Security-Policy that allows scripts, images and
  connections only from the server's own origin; HSTS; no framing; no
  referrer; `no-store` on every API response.
- **What a note can do.** Nothing: its HTML is sanitised, remote images
  are not loaded, and files served from the vault are sandboxed. A PDF
  is the exception to the last part: its bytes are read by pdf.js in a
  worker of the app's own origin, where the sandbox of the `/api/raw`
  answer does not apply. What stands there instead is pdf.js itself and
  the page's policy: no script from the document is run (scripting and
  XFA forms are off), nothing but canvases reaches the page, and there
  is no `eval` and no WebAssembly.

Not covered: a compromised browser or device with a live session; a
device with the offline mode on in the hands of somebody else (limit 13); a
compromised Google account of the owner; the reverse proxy and TLS setup,
which are part of the deployment (milestone 4).

## Known limits

These are real and are not hidden by the UI.

1. **Late writes into a displaced inode.** A program that had already
   resolved the path to the old inode when we swapped it out keeps writing
   to that inode, which is now in the safety store. Two ways to get there:
   it opened the note earlier without truncating it; or its
   `open(O_TRUNC)` was in flight at that instant (the kernel looks the name
   up first and truncates afterwards, so a swap can land in between). The
   second case is a window of microseconds inside one system call; the
   stress test hit it once in about 4,500 accepted deletes and not at all in
   about 32,000 accepted saves. Both are caught by the 1 s / 5 s / 30 s
   re-checks and reported, with the writer's complete content preserved. A
   write later than 30 s after the swap is not noticed.

2. **Momentary exposure of a rejected save.** If another writer lands in the
   few microseconds between the final stat and the swap, our content is the
   file until the rollback completes (about 100 µs). A third program reading
   in that moment and writing back would carry our rejected text along and
   drop what the second writer added. This needs two independent coincidences
   inside ~100 µs. It cannot be prevented from one side; it is made
   recoverable (the displaced version is preserved in the safety store) and
   loud (every rollback raises a late conflict). In the stress test below,
   with writers colliding thousands of times, a rollback happens 0 to 3
   times per ~15,000 operations.

3. **Half-written reads.** If an in-place writer is mid-write, the UI can
   briefly show an empty or truncated note; the watcher corrects it within
   about 100 ms. Saving against such a state is refused as soon as the
   writer finishes, because the hash no longer matches. Deleting a file
   whose ctime is younger than 30 ms is refused outright.

4. **What happens inside Obsidian Sync is out of reach.** If our accepted
   save and an edit from the phone meet inside `ob sync`, it merges or
   creates a `(Conflicted copy)` by its own rules. The copy appears in the
   tree like any other file.

5. **Detection is not prevention for limit 1.** When a late conflict is
   reported, our version is already on disk and may already have been
   uploaded by `ob sync`. Nothing is lost (both texts exist), but putting
   them together is manual.

6. **External writers can overwrite us.** A script that read a note, was
   slow, and writes it back after our save destroys our save. From the
   file's point of view that is simply the newest write. The client is told
   through the watcher. In the stress test this accounts for all edits that
   are not on disk at the end.

7. **Durability on power loss** relies on `fsync` of the temp file and of
   the directory; ext4 with default options is assumed.

8. **Push on write: the check and the upload are two calls.** An edit from
   another device that reaches the cloud in the second or so between them
   is overwritten there. Without push on write the same collision would
   have been kept as two copies by the periodic sync. The cloud's own
   revision history is the only way back. The window is about one rclone
   call long; before the conditional check it was a whole sync interval.
   The same window exists for a new note: if another device creates the
   same name in the cloud between the check and the upload, Google Drive
   ends up with two files of that name. And if Drive already holds two
   folders with one name, rclone lists one of them, so a note in the other
   reads as absent. The removal after a delete has the same nature: it
   goes by content at the moment it runs, so a byte-identical copy that
   another device put at that path in the meantime is removed with it.
   And the hash comparison cannot tell a version from an earlier,
   identical one: if another device restores the note in the cloud to
   exactly the content one of this server's pending saves was based on,
   the next upload replaces that restore.

9. **Push on write: a removal that cannot be undone in time.** If the
   upload of a note is cancelled by a delete but had already arrived, the
   copy is removed from the cloud by the rule above. If that removal fails
   (network, rclone), or the server restarts in between, the periodic sync
   brings the deleted note back. Nothing is lost; the delete has to be
   repeated. The same happens if rclone does not stop within 5 s of being
   cancelled and its upload arrives after all.

10. **Push on write: a delete or rename request interrupts the upload of
    that note even if the request is then refused** (a stale version, a
    wrong path). The upload starts again at once, so the cost is one
    repeated upload, and up to 5 s added to that request while rclone is
    being stopped.

11. **Safety store in another mount point** (see "The safety store").
    These things are weaker than with a rename. A late write is kept
    only while the server holds the displaced inode: for 30 s, and not
    across a restart. After that, what is written into it is lost; with a
    rename it is not reported either (limit 1) but stays in the store for
    the retention period. A file inside a deleted folder that another
    program still has open is removed if it is unchanged when it is
    looked at; a write after that instant is lost. Deleting a large folder
    takes as long as copying it, and saves of notes that share its lock
    (1 in 256) wait meanwhile. If another program recreates the folder's
    name during the copy and the copy then fails, the delete is answered
    as an error and the original folder goes to the store at the next
    start. The server holds one open file per displaced version for 30 s.
    One writable mount that covers both the vault and the store avoids
    all of this.

12. **A hash in the tree listing can be out of date.** `GET
    /api/tree?hashes=1` gives the hash the watcher last computed, if the
    file still has the size and mtime the watcher saw. A file rewritten
    with content of the same size inside one timestamp tick of the
    filesystem (1 to 4 ms on kernels before 6.13), or replaced by a tool
    that preserves size and mtime, keeps its old hash in the listing
    until it is written again or, in the second case, until the watcher
    looks at it (80 ms, at most one rescan period). A client that keeps a
    copy of the vault then does not fetch the new content. Nothing on disk
    is at risk: a save based on the old content names the old hash and is
    refused, and the answer carries the current version.

13. **Offline: the copy is readable without signing in.** It is not
    encrypted. Whoever can open the browser profile of a device with the
    switch on can read the vault as it was at the last sync, with no
    network and no session. "Sign out on all devices", `vaultd sessions
    revoke-all` and the end of a session reach such a device only when it
    next talks to the server;
    until then its copy stays. The protection is the device's own lock
    and disk encryption.

14. **Offline: unsent changes outlive the session.** After a `401` the
    outbox, which holds note text, stays on the device until somebody
    signs in there or turns the switch off.

15. **Offline: the browser can throw the copy away,** and unsent changes
    with it. Safari removes script-written storage of a site that was
    not opened for seven days unless it is installed to the home screen;
    any browser may under storage pressure unless it granted persistent
    storage (the sidebar says when it did not). The installed app on iOS
    has its own storage and its own sign-in, separate from Safari's.

16. **Offline: sending happens only while the app is open.** There is no
    background sync.

17. **Offline: notes not open in an editor are merged unattended.** If a
    note changed here and elsewhere in different lines, the merged text
    is saved without anybody looking at it first; a notice names the
    notes. The replaced version is in the safety store like any other.

18. **Offline: a merge can bring back what was undone elsewhere.** The
    longer a change waits, the more the note may have moved. A line
    edited here and since removed elsewhere is a conflict and is shown;
    a line added here next to text that was since rewritten is merged in
    as it is.

19. **Offline: two tabs on one note.** Only the tab that opened the note
    first keeps its unsent text on the device. With the offline mode on a
    save is given up after 20 s without an answer and tried again; if the
    first one arrives after all, the tab that does not own the note sees
    a conflict with its own earlier text. If the browser does not
    release a closed tab's lock (not observed), a note stays in that
    state until the browser restarts.

20. **Offline: search shows the copy,** which is the vault as of the
    last sync plus what was typed here. The port of the search agrees
    with the server on the shared test file; text in scripts the file
    does not cover may match differently.

21. **Offline: attachments.** Files over 16 MiB are not kept. Audio and
    video are kept whole and may not play offline in Safari, which asks
    for byte ranges. A file over 4 MiB has no hash in the listing and is
    fetched again when its size or mtime changes.

22. **Offline: a delete that is refused is forgotten.** If the note
    changed before the delete reached the server, the note stays and the
    user is told once; the delete is not retried.

23. **Offline: a hash that is out of date in the listing (limit 12)
    leaves the copy out of date** for that file until it changes again.
    Editing it offline then starts from the old text, and the save is a
    merge or a conflict when it is sent, not a loss.

24. **Offline: rolling the server back** to a build without the worker
    leaves the worker and the copy on devices that have the switch on:
    the old frontend has no switch. The worker then keeps serving its
    cached page whenever the server is slow or away. Turn the switch off
    on every device first (DEPLOY.md).

25. **Offline: not tried on a real phone.** The browser tests run in
    Chromium with desktop and phone layouts (and WebKit when asked for).
    Installing to a home screen, iOS storage rules, Google sign-in
    inside an installed app and behaviour on a real flaky network were
    not exercised.

26. **Comments: code is recognised roughly.** A `%%` inside an indented
    code block (four spaces) starts a comment, and so does one inside
    inline code that spans two lines. Inside a comment a fence is text,
    so an unbalanced fence in a comment does not swallow the rest of the
    note in the reading view, but the editor's parser still sees it and
    stops drawing the markup after it in live preview.

27. **Pictures: what the page cannot notice.** A picture replaced while
    the event stream was down by a file of the same length and
    modification time keeps its address, and the page shows the old one
    until it is reloaded or the file changes again (the listing has
    nothing else to go by; compare limit 12). A file list request that
    fails after a `change` event leaves the old picture until the next
    list. Only files with a picture's extension (`isImage` in
    `web/src/lib/links.ts`) make the page fetch the list when they
    change; an image written as `![](file.ico)` is followed only by
    lists fetched for other reasons. With the vault kept on the device,
    a picture that the worker answered from its copy is asked for again
    only after the next `hello` that follows: if the stream stayed up
    (a proxy error for that one request), or the answer came just after
    the `hello`, the copy stays on screen until the next reconnect or
    change.

28. **Offline: the copy of an attachment can stay behind the file.**
    Older than the change that made pictures follow their files
    (2026-11-22), found in its review, not fixed yet. All of it concerns
    what is shown or downloaded without the server; with the server the
    page asks the server.
    - A `change` event does not renew the copy of a binary attachment;
      the next full pass (every reconnect) does, and so does the page
      when it shows the file. A device that loses the server right
      after a picture changed shows the previous one.
    - For an attachment that is also text (an SVG, a text file) the
      event renews the text in the mirror and not the bytes in
      `svitok-raw`; the full pass then finds the hash current and skips
      the file. The bytes stay old until the file changes while the
      stream is down, or the page shows it with the server reachable.
    - The sync fetches bytes through the worker. If that request gets
      no answer and a copy exists, the worker answers with the copy and
      the sync records the file as current over old bytes.
    - Two answers for one file that arrive in the wrong order can leave
      the older one as the copy.
    - The event path has no size limits: a text file over 2 MiB is
      stored in the mirror when it changes, although a full pass would
      not store it.
    - A download that went through the worker keeps its own copy,
      which the sync does not renew: without the server the download
      link gets that copy, however old, before the copy made for
      showing. A `404` for the shown address leaves it until the next
      full pass. (In Chromium a click on the Download link did not go
      through the worker at all; only a `fetch` of that address did.)

29. **Offline: what can still be left behind at a sign-out or
    switch-off.** No vault content was left in any case that was tried,
    but these are not closed:
    - The check before a write and the removal are not one step. A
      write that passed the check a moment before the copy was removed
      is taken back by the check after it; a tab that the browser froze
      in between takes it back only when it runs again.
    - After a sign-out in one tab, another tab stops storing only when
      the `signout` message arrives (the switch it reads at once). A
      `401` is not announced to other tabs at all: each stops at its
      own `401`, at its next request or within seconds through the
      event stream; one that is closed or loses the connection first
      can leave an answer that was on its way until the next start
      with a connection.
    - A tab closed between telling the server about a sign-out and
      removing the copy leaves the copy until the next start with a
      connection (as before this change).
    - A tab closed in the middle of a switch-off can leave the worker
      registered and its cache of the page and scripts behind a switch
      that shows off, with nothing of the vault in it, until the switch
      is turned on and off again.
    - The worker looks for the page's mark and then opens the cache; a
      removal between the two is noticed and undone, but a cache marked
      again in that same instant can be removed with it, and the sync
      then records attachments as current without their bytes (limit
      28). A device that is out of storage and cannot store the mark
      keeps no attachments and does not show the ones it has.
    - A tab where nobody is signed in can end up as the one tab that
      syncs, and then nothing is synced until it is closed or signed in
      (as before this change).
    With the switch off, whatever of the vault is left is removed when
    a page next starts.

30. **Offline: turned off and on again in the same page, the app cannot
    start without the server until the next build.** Turning the switch
    off removes the cache with the page and its scripts and unregisters
    the worker; turning it on again in the same page gets the same
    worker back, which does not install again, so that cache stays
    empty while the status says "ready". Reloading between off and on
    avoids it. Found in review on 2026-11-22, older than the change
    that was reviewed, not fixed yet.

31. **Tabs are addresses only.** A tab that is not shown has no editor.
    Its place in the note, its cursor and its view are remembered and
    put back, but the undo history of a note starts again when another
    note has been shown in between, and after a reload every tab opens
    at the top, in the view chosen last. The reading view is put back by
    its offset in pixels, which is not the same place if the window was
    resized or the text above it changed meanwhile. A file renamed or
    deleted by another program leaves its tab on the old address ("not
    found" when shown). Two browser windows of one browser share one
    stored list, and the last one to change its tabs decides what a
    reload brings back.

32. **PDF: pictures of pages, nothing more.** Text cannot be selected
    or searched, links and form fields inside the document do nothing,
    and a document that asks for a password is not shown (it can be
    downloaded). Only pages within a window's height of the visible
    ones are drawn; a page larger than 12 million pixels on the screen
    is drawn at a lower density. The whole file is fetched and held in
    memory, so a very large one may not open on a phone. Fonts that a
    PDF names without containing them are replaced by fonts of the
    device, and the predefined CJK character maps are not shipped, so
    such text can come out wrong. Without WebAssembly there is no ICC
    colour management, and JBIG2 and JPEG 2000 pictures decode more
    slowly. A changed PDF is followed the way a picture is, with the
    same blind spots (limit 27), and one more: shown from the worker's
    copy while the server gave no answer, it is not asked for again
    when the server is back, only when the file changes or the page is
    reloaded. A fetch that fails (the network, a `502`) is not tried
    again either: "could not be shown" stays until then. A text file
    named `.pdf` could be edited before and cannot now; if such a file
    has an unsent conflict from the offline mode, there is no view left
    to answer it in (not tried). The viewer adds about 2.3 MiB to what a device with the
    offline mode on keeps of the app. Tested in Chromium only, with
    PDFs the tests write themselves; one printed by Chromium was looked
    at by hand. No scanned or encrypted document was tried, and no real
    phone.

## Acceptance test 0

`internal/vault/acceptance0_test.go`, run with:

```
ACCEPT_DIR=/path/on/ext4 ACCEPT_OPS=1500 go test ./internal/vault -run TestAcceptance0 -v
```

Writers: four web clients over the real HTTP API (open, edit for 0–3 ms,
save with the version token; half of the conflicts are resolved "by hand"
and saved again) and two external processes (`tools/ext_writer.py`) writing
straight to disk, one with temp + rename, one overwriting in place in two
chunks. Each write appends one unique token, so a file's content is the set
of edits it holds. External writers serialise among themselves with `flock`
on files outside the vault, which the server knows nothing about; this rules
out losses between two external writers while leaving every race with the
web UI possible.

Rules checked after each run:

1. **Evidence.** For every accepted save, the safety store holds a file
   whose content hash equals the base hash *from the client's log*. That
   file is the inode the kernel swapped out, i.e. what was on disk at the
   instant of the write.
2. **Window.** No save or delete is accepted if another write to the file
   was committed strictly between the client receiving its base and sending
   its request. The intervals do not overlap, so clock error cannot make
   this rule misfire.
3. **Accounting.** Every committed token missing from the final file is
   either in the safety store and reported as a late conflict, or was
   overwritten by an external writer that read before the token was
   committed and wrote after.
4. **Integrity.** Every final file is byte-identical to the complete
   payload of some write; in the phase with only atomic writers, a reader
   sampling the files continuously never sees anything else; no temp files
   remain.

Phases: saves against rename + in-place writers; saves against rename-only
writers with the sampler; deletes against writers that keep re-creating the
files; and two control phases that run the same load against deliberately
broken write paths (check-then-rename, and last-writer-wins) and require the
rules to report violations.

The broken write path of both controls holds its window (between the
version check and the rename) open for 5 ms on purpose. On tmpfs the
natural window is a few microseconds, and the external writers are active
only for the first second or so of a default run (the web clients take
about twelve), so without the pause about every second run of the
check-then-rename control lost no edit at all and it failed for lack of
anything to catch. With the pause it loses some tens of edits per run
(18 or more in each of 40 runs on the 4-core arm64 development VM, with
the race detector and, without it, under full CPU load). The control is
still statistical, not deterministic. The pause exists only in the
test-only write path (`internal/vault/export_test.go`); the real write
path and the phases that run it are not affected. It adds a second or two
to each control phase.

The control phases matter. An earlier version of this design passed rules 1
and 2 but failed rule 3 about once per 8,000 edits: that is how limit 2 was
found, and why the re-check before the swap and the report on rollback
exist.

## Layout

```
cmd/vaultd          entry point
internal/config     configuration: environment, settings file, description of every setting
internal/setup      `vaultd config`, the terminal editor of the settings file
internal/vault      the only code that touches the vault: paths, read, write, safety store
internal/watch      inotify + rescan
internal/search     full-text search and backlink candidates
internal/auth       credentials (password + TOTP, Google), sessions, rate limiting
internal/push       optional upload of saved notes to a cloud remote through rclone
internal/api        HTTP handlers, event stream, static files, security headers
web/src             the browser UI; web/src/lib and doc.ts are UI-free logic
web/src/tabs.ts     the open tabs: which addresses, which one is shown (UI-free)
web/src/tabView.ts  where the user was in each tab: scroll, cursor (UI-free)
web/src/folds.ts    which groups of checked tasks are open, per note (UI-free)
web/src/lib/obsidian  Obsidian's syntax (comments, tags, grammar additions); imports nothing of the application
web/src/offline     the offline mode: copy of the vault, outbox, sync, local search (UI-free)
web/sw.template.js  the service worker; web/tools/sw-plugin.mjs fills it in at build time
web/e2e             browser tests
tools/              fixture generator, external writer for the stress test, rclone stand-in for tests
```
