---
"@instafy/cli": patch
---

Pages to share no longer say "checked" beside a value that says its page wasn't read, and the check names a comparison's column the page never draws.

- `instafy bind check` reads a value that is only words that say its page wasn't read ("Not read", "The page didn't answer in time", "Refused by robots.txt", the browser's words for any page that stopped it, in English only), or such a note where there is no value, as a note: it counts as no value and cites no page. A value read on its page stays a value, whatever words it holds or its note says of another page. New starter pages draw such a note the same way, with where to check, never "checked" or "seen". A page keeps the `site.js` it was made with, so on an older one the check names such a value while it cites the page.
- New starter pages draw a value with no source as "<value>, not checked" (a checklist: "to confirm"), so a value Octo had is shown, marked, instead of "Unknown".
- A comparison's column past its fifth, which the compare starter never draws, fails the check by name, with where to put its values (each item's Details, or in place of a column).
- Where the page doesn't show something, a failing check's `--json` answer has one plain line about it for the person (`for_the_person`, as Markdown). `--files-only` reads the page's files only: it posts no card and never loads the page.
