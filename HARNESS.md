# Harness: how the agent side of the project is organised

Where the instructions, subagents and (later) skills for AI coding agents
live, and why. The product itself is described in `README.md`, `DESIGN.md`
and `DEPLOY.md`.

## Layout

```
AGENTS.md                      project rules, the only always-loaded tracked file (there is no CLAUDE.md)
CLAUDE.local.md                not tracked: paths of one development machine (vault snapshots, what not to touch there)
HARNESS.md                     this file
.claude/agents/<name>.md       subagents (Claude Code format)
.agents/skills/<name>/         skills; does not exist yet, see below
.claude/skills -> ../.agents/skills    symlink; created together with the first skill
```

## Principles

- **One copy of everything.** A runtime that wants a file somewhere else
  gets a symlink, never a second copy kept in step by hand.
- **Small always-loaded context.** `AGENTS.md` holds what every task
  needs: rules and pointers. Procedures go to skills, roles to subagents,
  reference material to the docs; all of those are read on demand.
- **Vendor-neutral where a shared convention exists** (`AGENTS.md`,
  `.agents/skills/`), one vendor's format where none does (subagents).

## AGENTS.md

Read automatically by Claude Code and by most other agents. There is no
`CLAUDE.md` and no symlink under that name: one file, one name.

The repository is public, so `AGENTS.md` names no path outside it. A
development machine that keeps vault snapshots or other things an agent
must not touch says where they are in `CLAUDE.local.md` at the top of
the working copy. Claude Code loads that file with `AGENTS.md`; it is in
`.gitignore` and is lost with the working copy, so write it again after
a fresh clone.

## Subagents

`.claude/agents/*.md`, YAML frontmatter plus a Markdown body that becomes
the subagent's system prompt. There is no cross-vendor format for these, so
the Claude Code one is the source.

| Subagent | Used for |
|---|---|
| `vault-safety-reviewer` | Read-only review of a diff that touches file handling, the watcher, auth, the API, the exclusion list, the offline mode or the service worker. When it is required: `AGENTS.md` → Review |

A reviewer is given the diff and not the author's explanation, so that its
reading is independent. The one thing it takes from the author is the
`e2e passed on tree <id>` line of `make e2e`, and it checks that itself
with `make tree-id`. On a match it runs only the spec files the diff touches,
so the 3-minute full suite runs once per review round. It runs browser tests with
`make e2e-reviewer`, on ports and folders of its own.

## Skills (none yet)

A skill is a procedure an agent loads when a task calls for it: a directory
with `SKILL.md` (frontmatter `name` and `description`, then instructions)
and optional `scripts/`. A likely first one: start the server on a
generated fixture, run `tools/ext_writer.py` against it, run the browser
tests.

When the first skill is added:

1. Put it in `.agents/skills/<name>/SKILL.md`. `.agents/skills/` is the
   location several runtimes (Codex, Gemini CLI, Kimi) read directly.
2. Create the symlink, once, and commit it:

   ```sh
   mkdir -p .agents/skills
   ln -s ../.agents/skills .claude/skills
   git add .agents .claude/skills
   ```

   Claude Code looks for project skills only in `.claude/skills/`, so
   without the link it does not see them. The target is relative
   (`../.agents/skills`, resolved from `.claude/`), so the link works in
   any checkout; git stores it as a symlink.
3. Check it: `ls .claude/skills/` lists the skill, and a new Claude Code
   session shows it among the available skills.
4. Add a line for the skill to `AGENTS.md`.

Rules for the link:

- `.claude/skills` is only ever the symlink. Never create it as a real
  directory and never put files "into" it by another path: skills are
  edited under `.agents/skills/`.
- If `.claude/skills` already exists as a directory when the link is
  due, move its contents to `.agents/skills/` first, then replace it.
- `.claude/agents/` stays a real directory; only skills are linked.

Rules for skills:

- The `description` decides when an agent loads the skill: say what it
  does and when to use it.
- Scripts do the mechanical work; `SKILL.md` says when to run them and how
  to read the result. Scripts find the repository root with
  `git rev-parse --show-toplevel`.
- Keep to the `name` and `description` fields; vendor-only fields make a
  skill behave differently between runtimes.
- A skill never contains secrets, production addresses or paths inside
  the vault, and nothing in it weakens a rule of `AGENTS.md`.

## Branches

Work happens on `develop`; production is built from `master` by another
agent on the production server. The rule is in `AGENTS.md`.
