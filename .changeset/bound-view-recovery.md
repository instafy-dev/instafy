---
"@instafy/cli": patch
---

Bound sites now catch up on actions completed while their first live connection opens. Retry failed record reads with `instafyBind.refresh()` and failed form downloads with `instafyBind.forms()` without resubmitting an action.
