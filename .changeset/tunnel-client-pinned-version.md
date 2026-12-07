---
"@instafy/cli": patch
---

When no tunnel client is installed, the CLI downloads rathole 0.5.0, the version Instafy's tunnel brokers and Desktop run, instead of whatever the upstream project released last, and it downloads it from the project's current address (`rathole-org/rathole`). A CLI that already cached a client under `~/.instafy/rathole/latest` needs 0.5.0 beside it: it downloads it once, into its own folder, unless Instafy Desktop has already put it there. That one download needs github.com. Where github.com cannot be reached, set `RATHOLE_VERSION=latest` to keep using the cached client, or `RATHOLE_BIN` to name a binary of your own. `RATHOLE_VERSION` still names any other version too.
