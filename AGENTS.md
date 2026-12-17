# svitok

Web UI for the owner's Obsidian vault. Read `README.md` for how to build and
test, `DESIGN.md` for the concurrency model and its limits, `DEPLOY.md` for
production, `HARNESS.md` for how these instructions, subagents and skills
are organised.

## Rules

- Talk to the owner in Russian. Code, comments, commit messages and docs are
  in English.
- Commit messages: no `Co-Authored-By` line.
- Branches: work on `develop`. Production is built from `master`, so
  `master` only receives fast-forward merges from `develop`, and only when
  the owner says to release. The remote is `ypeskov/svitok`.
- The vault is not under version control and is written by other programs
  at the same time. Any change to how files are read, written, renamed or
  deleted needs a test, and `make test` plus `make e2e` must pass before a
  commit. Changes to the save path also need `make accept`.
- Never touch `.obsidian/`. Never read or expose the excluded paths.
- The server listens on loopback only; never publish it without sign-in.
- No access to production from the development VM; do not try to get it.
- Do not build release binaries for production. Production is built on the
  production server from this repository by another agent; the job here
  ends with tested commits pushed to `develop`.
- Do not touch anything outside this repository and its test
  directories: neighbouring projects, snapshots of production.
- Test on generated fixtures (`tools/make_fixture.py`) or on a writable
  copy of a vault snapshot; a snapshot itself is read-only.
- The repository is public. No names, paths or addresses of a real
  installation or of a real vault in code, tests, docs or commit
  messages: use the example names of `DEPLOY.md`. Where the snapshots
  and their copies are on a development machine is in `CLAUDE.local.md`
  there, which is not tracked (`HARNESS.md`).

## Tests

- A failing existing test means the implementation is wrong. Never edit,
  delete, skip or weaken an existing test to make it pass. If the behaviour
  it pins must change on purpose, stop and ask the owner, naming the test
  and the reason. This covers `TestAcceptance0` and its rules, the tests of
  `internal/vault`, `internal/auth` and `internal/api`, and `web/e2e`.
- Bug fix: first a failing test that reproduces the bug, then the fix.
- End every task that changes code with a test report: which commands ran
  and their result, which tests were added, which existing tests were
  changed and why. A command that was not run is reported as not run.

## Review

Before committing a change to `internal/vault`, `internal/watch`,
`internal/auth`, `internal/api`, the exclusion list, the save logic in
`web/src/doc.ts`, the offline mode (`web/src/offline/`) or the service
worker (`web/sw.template.js`), run the `vault-safety-reviewer` subagent on
the diff and fix or report what it finds. It gets the diff, not the
author's reasoning.

The full browser suite runs once per review round, not twice. If
`make e2e` passed on the tree under review, give the reviewer the
`e2e passed on tree <id>` line it printed; the reviewer checks it against
`make tree-id` and then runs only the spec files the diff touches, plus
its own experiments, with `make e2e-reviewer`. Without that line, or when
the ids differ, the reviewer runs the full suite itself. Any change after
a review starts a new round.

## Docs

After every task, check that these still describe the code and update them
in the same commit:

- `DESIGN.md` — concurrency model, access model, known limits
- `README.md` — variables, API table, test commands, "Not done yet"
- `DEPLOY.md` — anything the production build or its configuration needs
- `CHANGELOG.md` — what an existing installation has to do by hand at an
  upgrade (a changed default, a removed variable, a moved file)
- `HARNESS.md` — subagents, skills, where agent files live
