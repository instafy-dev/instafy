---
"@instafy/cli": minor
---

Remove `instafy space provider-bindings` and `instafy hardware bindings`. Their `grant` and `revoke` never gave or took away access: they only kept a record in `.instafy/provider-bindings.json` and `.instafy/hardware-bindings.json`, which nothing in Instafy checked. A script that still calls them now stops with an error that says so and exit code 1. Files that these commands wrote stay in your folder, and you can delete them. `instafy hardware serial`, `opportunities` and `run` work as before.
