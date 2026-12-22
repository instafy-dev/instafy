---
"@instafy/cli": minor
---

Use `instafy bind actions <dir>` to inspect a site's actions and render them as HTML forms with the bundled client. Scripts requiring confirmation must run through the owner approval flow. The local `try` command now refuses them. The binder now rejects `ref` in `private_params` because record references are visible to other viewers. Rename any such private input. Static exports must copy the optional modules used by their client.
