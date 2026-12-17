# Obsidian syntax, on its own

What Obsidian adds to Markdown, recognised without knowing anything about
this application:

- `comments.ts` — `%%comments%%` and the frontmatter block (ranges in a
  text; `internal/search/comments.go` is its Go twin, and both pass
  `internal/search/testdata/comments.json`)
- `tags.ts` — `#tags`, nested tags, the `tags` property
- `syntax.ts` — additions to the editor's Markdown grammar
  (`@lezer/markdown`): `==highlight==`

The rule of this folder: a module here imports only its neighbours in the
folder and npm packages. Nothing from the rest of `web/src` (no React, no
store, no API, not even `../links`), so that the folder can become a
package of its own the day a second program needs it. `boundary.test.ts`
checks that on the text of every module, strictly: imports and re-exports
over any number of lines, bare and dynamic imports, `require`; it refuses
subfolders and any loading it cannot read from the text (a computed
`import()`, `import.meta.glob`). Rendering (markdown-it rules, CodeMirror decorations) is not
here: it lives in `../markdown.ts` and `../livePreview.ts` and calls these.
