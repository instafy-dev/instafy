# Notification implementation verification

## Desktop account switching smoke test

Use a temporary Desktop profile, two test logins with separate private spaces
and a controller configured for local testing. Enable notifications in the OS
for the exact app build. Development and installed builds can have different
permissions.

1. Sign in as A. Choose **Add account** in the account menu and sign in as B.
   Switch back to A and wait for Studio to load.
2. Minimize the window. After it loses focus, create a new assistant reply in
   B's chat. Wait for a native notification. Verify that only B's ledger lists
   the event and that it is seen but still unread. Keep A's chat active
   with updates more frequent than the 30-second poll. Check the alert
   appears once and stays unread across two polls. Verify it contains no
   account address, project name, chat title or message text.
3. Click the actual system banner or its entry in Notification Center. Check
   that the window restores and focuses, B is selected, and the expected space,
   chat and message are visible. Check that B's event is now read.
4. Repeat with the accounts reversed. Check that the first event does not
   alert again. Also check a click after signing out the target login and a
   switch with unsaved edits. A stale or canceled switch must leave the
   original account open without acknowledging the target as read.
5. Remove the test logins and temporary profile. Record the OS, app build,
   delivery and routing results. A simulated Electron click alone does not
   verify the OS handoff.

## Web account switching smoke test

Use one temporary browser profile with two logins. Record whether the browser
received an actual provider delivery or a simulated push. Check the system
notification click separately from a worker event replay.

1. Enable alerts for A. Switch to B with alerts off. Send A an event, then
   click its alert. Check the exact account, space and chat, and one read
   receipt from A. Signing out of B must leave A's subscription intact.
2. Enable both logins. Verify distinct subscriptions and repeat in each
   direction with one tab, two tabs and no open tab. When the destination
   already has a tab, only that tab should receive the destination.
3. Try a canceled switch with a draft, revoke access during confirmation,
   and paste a copied link while using a different login. Verify that no
   action changes the login or marks the event read.
4. Sign out of one login. A late push for it must not display a preview.
   Confirm the remaining login can receive its own event. Remove the test
   logins and temporary profile.

## Recent chats on web and Desktop

1. With one login, check that the expanded sidebar lists recent chats without
   an account label. **More → Activity** should use the full content width.
2. Add a second login with a separate space. Keep the first account open and
   send a test reply to the second account. Verify that a blue dot appears
   beside the other login's chat without opening the account menu.
3. Open Home and complete setup if needed. Confirm that the private chat
   belongs to the first login. The sidebar should still offer both accounts’
   chats. Open **More → Activity** and check that its unread list and read
   actions cover only the current login.
4. Open the other login's chat from the sidebar. Verify the destination
   account, space and transcript, and check that the dot clears only after
   the message is visible. Return via the sidebar and verify the first
   account's draft is intact.
5. Revoke the other account's access and click its stale row. Verify that
   Studio stays in the original account and sends no read acknowledgement.
6. Leave an edit unsaved and start a switch. Revoke the target login in
   another tab during the confirmation. Confirm leaving and check that the
   original edit remains available. Repeat with revoked space access.
7. On a narrow touch screen, leave only the other login unread. Confirm the
   composer shows a dot. Open from the title and then the composer. Both must
   show the same rows, including open drafts once each. Delay one login's
   response and verify the row under a finger stays put. Reopen for fresh order.
8. Check history, New chat, the labeled tools and Back from More in portrait
   and landscape. Hide, archive and trash test chats. Check they disappear
   while metadata saves and after reload. Restore a chat and check it returns.
9. Fail one login's recent list request and then both. Check Retry in each
   state and verify a successful empty response alone shows the empty state.
10. Delay a Desktop alert lookup, select another chat manually and let the
    lookup complete. The manual selection should remain active. In two web
    tabs using different logins, confirm the login without the browser push
    subscription can still show foreground alerts.

## Earlier integration checks

Verification performed on 2026-09-06 on the integrated support/notification branch,
without publishing, deploying, or changing a shared database. Existing support
changes were preserved. Package-manager hooks were avoided; Node checks used installed
package entry points directly.

## Database and controller

`python3 scripts/test-durable-notifications.py --controller-test notification --controller-test support --controller-test conversation_participants_include_scoped_display_names_without_email`
passed with all 77 public migrations, 27 notification-filtered Rust tests,
12 support-filtered Rust tests, and the existing participant-display/privacy test
after the recipient-semantics and exact-message read follow-ups.
The script created and removed its own PostgreSQL cluster and used a separate
clean database for the HTTP and worker tests.

Verified behavior includes:

- Customer-visible support reply creates one owner-only notification.
- A source rollback or outbox insertion failure leaves neither partial source
  state nor a partial notification.
- Resolving emits once; repeating the resolved update emits nothing. Reopening
  and resolving again produces a distinct event.
- New resolution transitions reserve the legacy claim atomically, preventing
  older clients/controllers from claiming a duplicate support toast. SQL checks
  execute the old claim predicate and verify rollback, outbox failure, delivery
  eligibility, and unchanged support unread state. Earlier eligible resolutions
  retain the legacy claim fallback.
- Six initial producer types work, including human conversation replies,
  failed-run deduplication, and quiet-automation suppression. A quiet sentinel
  after an earlier answer still produces completion; after words along the way,
  a to-do list and a hidden line it produces nothing.
- Selected human mentions reach authorized shared-conversation nonparticipants;
  participant/mention overlap deduplicates and the sender is excluded. Wrong-project
  and private nonparticipants are filtered, revoked access hides existing entries
  and prevents queued delivery, and muting external delivery retains center entries.
- Private creation commits intended participants atomically before its first
  message. Router tests cover initial-message delivery, participant follow-up,
  malformed/oversized IDs, unauthorized creation rollback, and idempotent sends.
- Visible team-automation replies notify actual non-owner participants while the
  owner keeps its terminal event. Quiet evaluations and control-plane failures
  do not expand delivery to other project members.
- Sixteen concurrent producer attempts share one event/recipient/job, and
  sixteen concurrent resolutions produce one transition event.
- Concurrent workers never share a lease. Crashes recover with new lease
  tokens; stale attempts cannot send or finalize another worker's lease.
  Exhausted jobs stop at eight attempts.
- Source access revocation, account reassignment, read/archive state, and
  preferences prevent delivery. A displayed toast suppresses pending external
  delivery while the notification remains unread.
- HTTP pagination, old mark-all watermarks, account isolation, preview defaults,
  invalid requests, archive, and the separate support cursor behave correctly.
- Viewing a conversation acknowledges exact message IDs, leaving concurrent,
  newer, and backdated unseen messages unread. Account pins, revoked private or
  project access, batch/body limits, duplicate IDs, support-cursor independence,
  and cancellation of pending push delivery are exercised through the real router.
- A mocked transient delivery retries with the same event ID, succeeds, and
  preserves its attempt history. Expired endpoints are removed with terminal
  audit retained.

Web Push and APNs HTTP contracts were tested against local mocks. Web Push
encryption matched the published RFC 8291 vector byte for byte. Additional tests
cover unsafe URLs/IPs/DNS answers, redirects, provider result bounds, native
platform validation, concurrent registration caps, exact lease tokens, and
authorization changes during transport preparation.

`cargo check`, `cargo check --tests`, and `cargo fmt --check` passed for the
runtime controller. Existing unrelated Rust warnings remain. The migration
catalog check and `git diff --check` passed.

## Frontend and desktop

The final complete frontend unit run passed **440 files / 2,988 tests**, including
the subsequently integrated loading/recovery changes from protected main. Frontend
TypeScript, ESLint, and the Vite production build passed. The build reported
existing bundle-size and browser-data warnings.

Notification regressions cover canonical links, account switches, native
registration intent, late callbacks, queued toast acknowledgement, center
filters/read/archive/preferences, service-worker presentation, and notification
click routing. An earlier focused run passed **17 files / 94 tests** after the
integration fixes. Frontend TypeScript and ESLint were rerun successfully.
Desktop bundling and ten focused deep-link tests passed.

The mention/private-chat follow-up covers immediate messages, initial queues and
edited queues, including rich-mention identity after server queue hydration,
removal of stale mention IDs, preserved browser context, 32-person limits, and
private-chat creation/proof/account/project/unmount guards. The new composer
remains unavailable when an older controller fails to confirm atomic participant
creation. The final broad run includes those checks and normal conversation-view
read acknowledgement. Its focused hook/service run passed **15 tests**, including
hidden or covered messages, scrolling without a new intersection threshold,
bounded batches/retries, and delayed account/session changes.

Independent review reproduced and fixed a service-worker account switch during
window lookup, a delayed old-account iOS registration overwriting the new account,
and external clicks discarding the event ID without acknowledging read state.
Regressions now cover account revalidation before presentation, serialized native
registration/cleanup, event/account identity surviving cold-start login, and
wrong-account redirects before protected resources render. Delayed click
acknowledgements cannot navigate back after Studio unmounts. Native request-order
reproduction retains the new account's token; this is a simulated provider boundary.

A GitHub run exposed a cold-import race in a foreground-toast test. That test now
waits for the actual lazy module imports before asserting presentation; five
fresh-process focused runs passed. Production presentation timing was unchanged.
Diagnostic-redaction tests generate inert JWT/PEM-shaped fixtures at runtime rather
than storing credential-shaped literals; production redaction and scanner policy
remain unchanged.

Desktop's separate TypeScript check still reports **28 existing diagnostics**
around module resolution, workspace exports, speech, and updater code. An isolated
copy of `HEAD` produced the same diagnostic messages; they were not introduced by
this change. Desktop bundling and the relevant runtime tests passed.

The older environment-gated assistant-notification smoke was updated to expect
durable events, account-scoped opt-in, stable tags, and generic private previews.
That live-app smoke was not run; the isolated browser suite below was run instead.

A `playwright.notifications-ci.config.ts` browser suite passed **3/3** in
installed Chrome at **1280×900** and **360×800**. Two of its cases drove the
notification center's own bell and dialog, with the production status queue,
IndexedDB, and HTTP client and synthetic controller/authentication and
OS-delivery boundaries. They checked a background reply envelope and exact
support target click, a second browser context changing from unread to read solely
because that click uses the production authenticated destination consumer (without
a manual **Mark read** action), resolution
followed by reopen and a second resolution, pagination/filter transitions,
archive/read-all, and persisted preferences. Four All/Preferences screenshots
were visually checked for readable controls and overflow. The suite caught a real
regression: switching to Unread after loading extra All pages must discard
previously loaded read items.

Those two cases and that config no longer exist. The bell and dialog were removed
on 2026-09-12, when the inbox moved into Home and the preferences into Settings;
no CI job ran the suite, so the two cases failed unseen from then on. Unit tests
cover the center's data and toasts, the click and its destination, Home's rows
and the preferences (`NotificationCenter.test.tsx`, `notificationClick.test.ts`,
`notificationClickDestination.test.ts`, `homeNotifications.test.ts`,
`NotificationPreferencesSettings.test.tsx`), and `notification-preferences.spec.ts`
checks the preference controls in a real browser.

The third browser case uses the production conversation-read hook and HTTP service
with an explicit synthetic transcript and backend. Actual Chromium layout,
IntersectionObserver, and hit testing prove that a covering dialog causes no
read writes; revealing and scrolling mark only the exact exposed messages;
hydrating an offscreen new message and hiding the chat do not mark it read.
It is `conversation-notification-read.spec.ts` now and runs with the required
browser UI checks ([Testing](Testing.md)), from the repository root:

```sh
pnpm test:browser:ci browser-ui
```

The support lifecycle browser suite separately passed **2/2** at desktop and
narrow-phone sizes. The customer CLI build, **16 support tests**, and clean
npm-artifact install/run test also passed.

## What these results do not establish

Database tests use a minimal local Supabase identity schema; they do not test
the hosted authentication service. Browser and transport simulations use
synthetic identities and mocked HTTP/provider boundaries. They do not establish
real provider acceptance, notification permission behavior, native provisioning,
or physical-device receipt.

Deployed VAPID/APNs configuration was **not verified**. No authoritative running
production controller or deployment configuration was inspected. Android push
registration is explicitly disabled and no FCM delivery is claimed.

The remaining browser/PWA, physical iPhone, packaged Electron, and deployment
checks are in the [notification rollout checklist](Notifications.md#configuration-and-operational-verification).
