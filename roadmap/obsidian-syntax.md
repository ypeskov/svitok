# Obsidian syntax: what Svitok renders

The owner reads the vault only through Svitok, so Obsidian syntax shown
raw is a bug from his side. This is the audit against Obsidian's own help
("Obsidian Flavored Markdown" and the pages it links to:
<https://obsidian.md/help/obsidian-flavored-markdown>, `/syntax`,
`/advanced-syntax`, `/callouts`, `/embeds`, `/links`, `/tags`), read on
2026-11-22, and the order in which the gaps are closed.

Status: **works** — as in Obsidian's Reading view; **partial** — renders,
but some forms or details differ; **missing** — shown as source text or
wrongly. "Live" is live preview in the editor.

## How often each construct occurs

Counted with a script over the snapshot of 2026-11-20 (468 notes, the
excluded paths not read), outside code blocks and inline code. The
snapshot has no `%%` at all; the owner reports that two notes now keep a
data section in a `%%` block, so comments are used in the live vault and
come first anyway.

| Construct | Notes | Occurrences |
|---|---:|---:|
| `[[wikilinks]]` | 170 | 764 |
| tables | 133 | 368 |
| frontmatter with `tags` (124 as `[a, b]`, 1 as a list; no nested tags) | 125 | 125 |
| `[text](<path with spaces.md>)` | 63 | 310 |
| task list items (`[ ]` 51, `[x]` 89, other statuses 0) | 10 | 140 |
| inline `#tags` (mostly IRC channel names such as `#nikolaev`, one CSS colour `#2E74B5`; Obsidian counts both as tags) | 7 | 40 |
| inline HTML | 14 | 15 |
| `~~strikethrough~~` | 3 | 12 |
| backslash escapes | 6 | 9 |
| block ids `^id` | 2 | 45 |
| callouts (`warning`, `info`; none foldable or nested) | 2 | 5 |
| `==highlight==` | 1 | 6 |
| `[[note#heading]]` | 1 | 1 |
| `<!-- html comment -->` | 1 | 1 |
| `%%comments%%` | 0 (2 in the live vault) | |
| code fences by language: none 63, `bash` 20, `json` 9; `mermaid` 0 | | |
| footnotes `[^1]`, inline `^[…]`, math `$…$` / `$$…$$`, any `![[embed]]`, image sizes, `[[#^block]]` links | 0 | 0 |

## Audit

| Construct | Reading view | Live | Notes |
|---|---|---|---|
| **Comments** `%%…%%`, inline and block, unclosed runs to the end | works | works (dimmed, not hidden) | Not inside code or frontmatter; `\%\%` is literal. Search finds comment text, backlinks skip links in comments (as Obsidian). Moving a note still rewrites links inside comments (Obsidian does not); deliberate, see DESIGN.md |
| Internal links `[[note]]`, `[[note.md]]`, `[[path/note]]`, display text `[[n\|text]]` | works | works | |
| Link to a heading `[[note#h]]`, same note `[[#h]]` | works | works | |
| Link to a subheading `[[note#h1#h2]]` | partial | partial | Shown, but the scroll looks for a heading named `h1#h2` |
| Link to a block `[[note#^id]]` | partial | works | Opens the note; does not scroll to the block |
| Markdown links to notes `[t](n.md)`, `[t](<a b.md>)`, `%20` | works | works | Not rewritten when the note moves |
| `obsidian://` links | missing | missing | Not used in the vault |
| Block id `^id` | works | — | Hidden in the text |
| Embed a note `![[n]]`, heading `![[n#h]]`, block `![[n#^id]]` | works | source text | One level deep |
| Embed an image `![[img.png]]`, width `![[img.png\|100]]` | works | source text | |
| Image `![[img.png\|100x145]]` (width x height) | works | source text | Never wider than the text column; the height then follows the width |
| Markdown image size `![alt\|100](img)`, `![alt\|100x145](img)` | works | source text | |
| External images | — | — | Deliberately not loaded (no third-party requests); shown as a link |
| Embed PDF `![[a.pdf]]`, `#page=3`, `#height=400` | missing | source text | Shown as a link; the link opens the PDF in the page |
| Embed audio, video | missing | source text | Shown as a link |
| Embed canvas, search results | missing | source text | Out of scope |
| Footnotes `[^1]` and `[^1]: text`, named `[^note]` | works | source text | Numbered in order of use; a click goes to the note and back (was rendered as a link before) |
| Inline footnotes `^[text]` | works | source text | Obsidian: Reading view only |
| `==highlight==`, coloured `==🔴text==` (🔴🟠🟡🟢🔵🟣) | works | works | Live preview: the plain highlight colour for every form, the emoji stays in the text |
| `~~strikethrough~~` | works | works | |
| Bold, italic, `***both***`, `__`/`_` forms | works | works | |
| Tags `#tag`, nested `#a/b` | works | works | Drawn as a pill; a click searches for `#tag`. The search is substring search: `#a` also finds `#ab` |
| Tags in frontmatter `tags: [a, b]`, YAML list, `tag:` | works | — | A row of tag pills above the text |
| Properties (frontmatter) | missing | partial | Not shown on purpose: the reading view shows only the tags; the raw YAML is in the editor. Obsidian shows a table |
| Task lists `- [ ]`, `- [x]` | works | works | Clickable, in numbered lists too |
| Other task statuses `- [?]`, `- [-]` (Obsidian: checked) | works | source text | Checked, with `data-task` on the item; a click unchecks to `[ ]` |
| Callouts `> [!type] title` | works | source text | |
| Callout types and aliases (13 types, 17 aliases), unknown type as `note` | partial | — | Colours for some types only, no icons |
| Foldable callouts `[!type]-` / `[!type]+` | works | — | A `<details>`: `-` starts folded, `+` open |
| Nested callouts | works | — | |
| Code blocks, ` ``` ` and `~~~`, indented | works | works | |
| Syntax highlighting in code blocks | missing | missing | Obsidian uses Prism in the reading view |
| Math `$…$`, `$$…$$` (MathJax) | missing | source text | Deferred by the owner |
| Mermaid diagrams | missing | source text | Shown as a code block; deferred by the owner |
| Tables, alignment, `\|` in cells | works | source text | |
| Horizontal rules `---`, `***`, `___`, `- - -` | works | works | |
| Line breaks: a single newline is a break | works | — | Obsidian's default ("strict line breaks" off) |
| Backslash escapes | works | works | |
| Inline HTML | works | — | Sanitised by DOMPurify; Markdown inside HTML is not rendered, as in Obsidian |
| HTML comments `<!-- -->` | works | — | |

## Order of work

By the counts above, after comments (the owner's priority 1):

1. `%%comments%%` — done.
2. Tags: inline `#tag` and nested `#a/b` as links that search for the
   tag, plus the `tags` property as the same links (125 notes have one) —
   done.
3. `==highlight==` — done.
4. Then the constructs with no occurrence in the vault, cheapest first:
   footnotes (fixes the wrong rendering), image sizes (`WxH`, Markdown
   form), other task statuses, foldable callouts — done.
5. Math and Mermaid: none in the vault. Both need a large library (loaded
   only when a note has them) and output that the sanitiser now forbids
   (`<svg>`, `<math>`). **Deferred by the owner (2026-11-22): not planned
   for now.** If they come back, the proposal was: load the library only
   for a note that has them, math as MathML, diagrams as an `<img>` with an
   SVG `data:` URL (no script, no network), each through DOMPurify.
