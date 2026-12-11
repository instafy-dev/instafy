---
"@instafy/cli": patch
---

Pages made with the new starters no longer show a value as checked when its own words say nobody read its page, and a comparison never drops a column without a word.

- `instafy bind check` reads a value that is only words that say its page wasn't read ("Not read", "The page didn't answer in time", "Refused by robots.txt", the browser's words for any page that stopped it), or such a note on a fact with no value, as a note: it counts as no value and cites no page. A value read on its page stays a value, whatever words it holds or its note says of another page. The starter pages draw such a note the same way, with where to check, never "checked" or "seen".
- The starter pages draw a value with no source as "<value>, not checked" (a checklist: "to confirm"), so a value Octo had is shown, marked, instead of "Unknown".
- A comparison's column past its fifth, which the compare starter never draws, fails the check by name, with where to put its values (each item's Details, or in place of a column).
- A check that fails for something the page doesn't show (an item, a column past the fifth, files from outside its folder) has one plain line for the person in its `--json` answer (`for_the_person`), and `--files-only` reads the page's files only: it posts no card and never loads the page.
