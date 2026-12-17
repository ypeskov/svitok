# Faster browser tests

What is left. A full `make e2e` takes 3.0 minutes in 4 parallel workers
(measured on 2026-11-22, commit 887d27e); how the tests run is in
`README.md`, "Tests". What was done is in the history of this file.

## Open

- **Phone layout only where it matters.** Every test runs twice, desktop
  and phone layout. Tests about conflicts, the stale page, push and the
  API do not depend on the layout. Saves some time, but it reduces what
  existing tests cover: the owner's decision, not done without it.
- **`--repeat-each` reuses the vault files of the first run**, so a test
  that expects a fresh file can fail on a repeat for that reason alone.
