# Settings style review

Run from `packages/frontend`:

```sh
pnpm exec vite --config tests/fixtures/style-followups-settings/vite.config.ts --port 5236
```

Open `/tests/fixtures/style-followups-settings/index.html?surface=invite-conflict&theme=light`.
Both `light` and `dark` work with these surfaces:

- `invite-conflict`, `invite-pending`, `invite-prepared`, `invite-error`
- `appearance`
- `notifications`, `notifications-error`, `notifications-blocked`
- `nudge`, `nudge-error`, `nudge-pending`

On the three nudge surfaces, look for “Get notified when replies arrive?” at the
top. Use the X to dismiss it or select **Enable**. The notice changes to
“Requesting permission…” and then “Notifications enabled.” In `nudge-error` the
first request fails and **Retry** succeeds. In `nudge-pending` the request stays
pending. Reload to show the offer again.

On `notifications-error`, select **Retry** to load preferences. Permission and
preference changes take 650 ms, as do **Share** and **Copy** on a prepared invite.

The visible settings, notices, theme control, fields and buttons are production
components. The fixture simulates permission requests and saves locally. It
does not authenticate, send invites, write to a clipboard, request operating-system
permission, or contact a controller. The project settings preview covers only
guest access. The provider and space identity imports throw if rendered.

Use `INSTAFY_REVIEW_BASELINE_SRC` with the shared fixture config to render saved
pre-change source through the identical fixture. No baseline source is committed.
Capture mobile with a coarse primary pointer and desktop with a fine pointer;
check the pointer mode before and after taking screenshots.
