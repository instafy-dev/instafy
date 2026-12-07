---
"@instafy/cli": patch
---

The CLI no longer carries a second way to install the tunnel client, through `cargo install rathole`, that no platform ever used. What it does is unchanged: it uses `RATHOLE_BIN`, then a `rathole` on `PATH`, then its own download.
