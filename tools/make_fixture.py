#!/usr/bin/env python3
"""Build a synthetic Obsidian vault for development and tests.

Usage: make_fixture.py TARGET_DIR

The fixture is deterministic and contains no real data. It covers the cases
the brief calls out: Cyrillic names, NFC and NFD file names, nested folders,
an index.md per folder, frontmatter, wikilinks (alias / heading / block ref),
ambiguous basenames, embeds, Google Drive links, checkboxes, CRLF and
missing-trailing-newline files, tabs, non-Markdown files, dot-folders and
the folders the tests exclude (Assistant/logs, Assistant/mbox).
"""
import base64
import os
import sys
import unicodedata

NFC = lambda s: unicodedata.normalize("NFC", s)
NFD = lambda s: unicodedata.normalize("NFD", s)

# A real 48x32 JPEG, so that image embeds can be checked in a browser.
TINY_JPG = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABh"
    "Y3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    "AAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAAB"
    "UAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAA"
    "AAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9Y"
    "WVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAM"
    "ZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0o"
    "OjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2Nj"
    "Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAgADADASIAAhEBAxEB/8QAGQABAAMBAQAAAAAAAAAAAAAAAAID"
    "BwEF/8QAIBAAAgIBAwUAAAAAAAAAAAAAAgMAAREEBVESISIycf/EABgBAAMBAQAAAAAAAAAAAAAAAAADBQQG/8QAGxEBAAEFAQAA"
    "AAAAAAAAAAAAACEBERITMRT/2gAMAwEAAhEDEQA/APHiJYhRP1C0j7MKhr7d4mN0fHFJY4ulSzYXAjd3DUsSXS1ZrLghurml7foE"
    "bfphSgKrFeRY7lfNxuGgRuOmJLwq814ljuN81G6oT/dTLkMxiWPUSHsSXssrG/tXiVxSh0k0tJL1tD2AqKvtXmQiAadt+vRuGlF6"
    "Cq815DnuN8XG4a9O36U3vKqxXiOe5XxUzRTmJLqUw1lyJXVw1zHF1NYbC5Iru43bCf4aZXvA5pOexp+xlZX9u8yERFKD/9k="
)


def write(root, rel, data, mode=0o644):
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    with open(path, "wb") as f:
        f.write(data)
    os.chmod(path, mode)


def build(root):
    if os.path.exists(root) and os.listdir(root):
        sys.exit(f"refusing to write into non-empty directory: {root}")
    os.makedirs(root, exist_ok=True)
    w = lambda rel, data, mode=0o644: write(root, rel, data, mode)

    w("index.md", "# Vault\n\n- [[Кухня/index|Кухня]]\n- [[_Перечни/index|Перечни]]\n- [[Dev Wiki/index|Dev Wiki]]\n")

    # --- Кухня: frontmatter, links of every kind, drive links -----------------
    w("Кухня/index.md", "# Кухня\n\n- [[Борщ]]\n- [[Сырники]]\n- [[Блюда/Йогурт домашний]]\n")
    w(
        "Кухня/Борщ.md",
        "---\n"
        "tags: [рецепт, суп]\n"
        "created:   2024-03-01\n"          # odd spacing must survive a save
        "aliases:\n  - Borscht\n"
        "---\n"
        "# Борщ\n\n"
        "Основа — [[Бульон|говяжий бульон]], см. [[Бульон#Варка]] и [[Бульон#^soak]].\n"
        "Подавать с [[Пампушки]] (заметки нет — unresolved).\n\n"
        "Фото: [борщ](https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view)\n\n"
        "![[borsch.jpg]]\n\n![[missing.png]]\n\n![[Бульон]]\n",
    )
    w("Кухня/Бульон.md", "# Бульон\n\n## Варка\n\nВарить 3 часа.\n\nЗамочить кости на час. ^soak\n")
    w("Кухня/borsch.jpg", TINY_JPG)
    w("Кухня/Сырники.md", "# Сырники\n\n- [ ] творог\n- [x] яйцо\n- [ ] мука\n\t- [ ] рисовая\n- [x] сахар\n")
    # NFD name, as created on macOS ("й" = "и" + U+0306, "ё" decomposed).
    w("Кухня/Блюда/index.md", "# Блюда\n")
    w("Кухня/Блюда/" + NFD("Йогурт домашний.md"), "# Йогурт\n\nФайл с именем в NFD.\n")
    w("Кухня/Блюда/" + NFC("Ёжики в томате.md"), "# Ёжики\n\nФайл с именем в NFC. См. [[Йогурт домашний]].\n")

    # --- _Перечни: lists, one without a trailing newline ---------------------
    w("_Перечни/index.md", "# Перечни\n\n- [[Покупки]]\n- [[Фильмы]]\n")
    w("_Перечни/Покупки.md", "- [ ] молоко\n- [ ] хлеб\n- [x] сыр\n")
    w("_Перечни/Фильмы.md", "- [ ] Сталкер\n- [x] Зеркало")            # no trailing newline

    # --- Dev Wiki: ambiguous basenames, CRLF, tabs, callout ----------------
    w("Dev Wiki/index.md", "# Dev Wiki\n\n- [[Systems/Setup]]\n- [[Projects/Setup]]\n- [[Windows]]\n")
    w("Dev Wiki/Systems/index.md", "# Systems\n")
    w("Dev Wiki/Systems/Setup.md", "# Server setup\n\n> [!warning] Осторожно\n> Не трогать прод.\n")
    w("Dev Wiki/Projects/index.md", "# Projects\n")
    w("Dev Wiki/Projects/Setup.md", "# Project setup\n\nСм. [[Systems/Setup]] и [[Setup]] (ambiguous).\n")
    w("Dev Wiki/Windows.md", "# CRLF note\r\n\r\nline two\r\nline three\r\n")
    w("Dev Wiki/Tabs.md", "# Tabs\n\n\tindented with a tab\n  \ntrailing spaces   \n")
    w("Dev Wiki/case.md", "# lower-case name\n\nLinked as [[CASE]] elsewhere.\n")
    w("Dev Wiki/<img src=x onerror=alert(1)>.md",
      "# XSS probe\n\n<script>alert('xss')</script>\n\n<img src=x onerror=alert(2)>\n\n[js](javascript:alert(3))\n")
    w("Dev Wiki/private.md", "secret-ish\n", 0o600)
    w("Dev Wiki/group.md", "group writable\n", 0o664)

    # --- Verses: plain text, long lines --------------------------------------
    w("Verses/index.md", "# Verses\n")
    w("Verses/Осень.md", "Унылая пора! Очей очарованье!\nПриятна мне твоя прощальная краса —\n")

    # --- Non-Markdown files -------------------------------------------------
    w("Dev Wiki/data.json", '{"a": 1}\n')
    w("Dev Wiki/notes.txt", "plain text\n")
    w("Dev Wiki/events.jsonl", '{"e":1}\n{"e":2}\n')

    # --- Must never be shown or served --------------------------------------
    w(".obsidian/app.json", '{"SECRET_MARKER_OBSIDIAN": true}\n')
    w(".obsidian/workspace.json", "{}\n")
    w(".trash/Удалённое.md", "SECRET_MARKER_TRASH\n")
    w("Assistant/index.md", "# Assistant\n")
    w("Assistant/logs/2024-01-01.jsonl", '{"msg":"SECRET_MARKER_LOGS"}\n')
    w("Assistant/mbox/inbox.txt", "SECRET_MARKER_MBOX\n")
    w("Assistant/pages/Сущность.md", "# Сущность\n\nВидимая страница Assistant.\n")

    n = sum(len(files) for _, _, files in os.walk(root))
    print(f"fixture vault: {n} files in {root}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    build(sys.argv[1])
