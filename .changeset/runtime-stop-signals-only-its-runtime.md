---
"@instafy/cli": patch
---

`instafy runtime stop` no longer signals other programs after a start that failed. When the runtime agent could not be run, `instafy runtime start` ended in an uncaught error and still recorded the agent, with the pid -1, and the next `runtime stop` sent its signals to every process of the person running it. A start that fails now says why and records nothing. A record that names no process, such as one an earlier version left, counts as not running: `runtime start` starts in spite of it, and `runtime stop` clears it.
