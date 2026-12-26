---
"@instafy/cli": patch
---

A page from `instafy bind serve --preview` now shows in Studio at every address your Instafy server lists, such as the desktop app's. Until now it showed at only one, and the frame stayed empty everywhere else. Nothing changes with a server that lists no others. A page that is already running keeps its old list: stop it (`instafy preview close` stops one that `--start` started) and open it again.
