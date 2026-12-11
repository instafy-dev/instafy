---
"@instafy/cli": patch
---

Pages to share no longer show a value as checked when nobody read its page, and a comparison never drops a column without a word.

- `instafy bind check` reads a value or note that says its page wasn't read ("Not read", a page that "did not answer", "could not be read" or "refused") as a note: it counts as no value and cites no page. The starter pages draw it the same way, as a note with where to check, never "checked" or "seen".
- The starter pages draw a value with no source as "<value>, not checked" (a checklist: "to confirm"), so a value Octo had is shown, marked, instead of "Unknown".
- A comparison's column past its fifth, which the compare starter never draws, fails the check by name, with where to put its values (each item's Details, or in place of a column).
- A failing check's `--json` answer has one plain line for the person (`for_the_person`) saying what the page doesn't show, and `--files-only` reads the page's files only: it posts no card and never loads the page.
