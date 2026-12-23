---
"@instafy/cli": patch
---

Make `instafy bind try` enforce the live binder’s 4,096-byte parameter limit after applying defaults. Oversized requests exit with code 64 before running the handler or saving records.

Send the correct boolean value when a bound site's checkbox uses the HTML `form` attribute to link to a form elsewhere on the page.
