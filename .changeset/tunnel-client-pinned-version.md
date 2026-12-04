---
"@instafy/cli": patch
---

When no tunnel client is installed, the CLI downloads rathole 0.5.0, the version Instafy's tunnel brokers and Desktop run, instead of whatever the upstream project released last, and it downloads it from the project's current address (`rathole-org/rathole`). A CLI that already cached a client under `~/.instafy/rathole/latest` downloads 0.5.0 once, into its own folder beside it. `RATHOLE_VERSION` still names another version (`latest` included), and `RATHOLE_BIN` a binary of your own.
