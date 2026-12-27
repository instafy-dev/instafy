# Shared Browser authorization

Shared Browser access is independent of workspace file access. Origin tokens use
two browser-specific scopes:

| Scope | Allows |
| --- | --- |
| `browser.view` | Capabilities, page metadata, the action feed, browser pixels, and the browser host's state (`GET /browser/host`). |
| `browser.control` | Focusing a page, navigation/history/reload commands, pointer/keyboard input, and starting the browser host (`POST /browser/host/start`). |

`fs.read` and `fs.write` do not grant browser access. Browser scopes are valid
only for an `http` origin token and do not require a workspace lease: browser
input changes an ephemeral Chromium session, not the canonical workspace.

## Transport rules

- `/browser/capabilities`, `/browser/pages`, and `/browser/actions` require
  `browser.view`.
- `/browser/collaboration` requires `browser.view` plus the controller-signed
  browser surface identity. View-only members may publish bounded presence and
  cursors but cannot acquire control. When a token refreshes, the current
  connection carries presence and control until the server welcomes its
  replacement. A disconnect clears Studio’s local control state immediately.
  Joining a different session discards any queued cursor movement.
- `/browser/pages/:pageId/focus`, `/browser/pages/:pageId/command`, and the
  input-only websocket require `browser.control` and the exact live driver
  lease. Ownership is rechecked immediately before every mutation.
- `POST /browser/pages/new` requires `browser.control`, but no driver lease: it
  opens one `about:blank` tab behind the tab on screen (a chat's own tab),
  sends no input to any page and changes no tab anyone is watching or driving.
  It answers 409 `browser_in_use` while an agent run holds the browser (or its
  marker cannot be read): the run's step guard takes a page that appears during
  a step for a window the step opened, closes it and fails the step. Once the
  browser has 24 tabs, it closes the tab used least recently after the new one
  opens (never the tab on screen, the one used last, or one of Octo's), and
  answers 409 `browser_tab_limit` only when no tab can make room.
- `POST /browser/pages/:pageId/end-pause` requires `browser.control`, but no
  driver lease: after a Stop ended the turn that paused on a person's fields,
  it puts back the outline each highlighted control had (the browser tools'
  own steps before a page is next read), sends the page no input and reads
  nothing of it. It acts only for the person that pause asked
  (`initiatorUserId`), on the page's latest pause in the browser's own log
  (`handoffId`), with no reading of the page or move to another since;
  otherwise it answers 409 and touches nothing.
- CDP screencast and a WebRTC offer require `browser.view`; both are pixel-only
  and close at the signed grant deadline. Their separate input websocket still
  requires `browser.control` and the live driver lease.
- RFB requires both scopes and the live driver lease because raw pixels and
  input share one protocol. The origin rechecks ownership before every
  client-to-VNC packet.
- `GET /browser/host` requires `browser.view` and `POST /browser/host/start`
  requires `browser.control`. Both answer 404 `browser_host_absent` on an
  origin without a browser host. The state reports only caller-relative
  flags, never a subject or user id. While a host is not ready, pages, page
  commands, CDP screencast, input and RFB answer 503 `browser_host_not_ready`
  before any CDP request or WebSocket upgrade.

Builder-or-higher Shared Browser surfaces request both scopes; Viewer surfaces
request `browser.view` only. Narrow metadata and command helpers request only
the scope needed for that operation. The controller proxy and runtime origin
enforce the same route-to-scope mapping so neither path can weaken the other.

## Steering an active browser turn

Steer adds text to an agent turn that is already running, and the runtime
delivers it to the model without an author. For a turn that drives a Shared
Browser or a Desktop Personal Browser (`browserTransport` of `shared` or
`desktop-personal`), that text would act inside one person's signed-in browser
session, so the controller limits steering to the person whose prompt started
the turn.

- The author is the `prompts.user_id` that dispatch recorded from the signed-in
  caller. Client metadata such as `metadata.userId` is never consulted.
- Any other caller, including a trusted service token without a user, receives
  `403` with code `browser_turn_steer_forbidden`. A browser turn with no
  recorded author cannot be steered by anyone.
- The refusal happens before anything is stored: no transcript message and no
  job input is created. Queue remains available to every member with write
  access, and a queued message starts a new turn after the current one ends.
- Ordinary agent turns keep the existing rule: anyone with write and
  conversation access may steer them. The limit follows the turn's
  `browserTransport`, not the machine that runs it, so an ordinary turn on the
  machine that hosts a Shared Browser is not covered. Separating that machine's
  ordinary turns from its browser is tracked as later Shared Browser work. A
  Desktop Personal Browser runtime only leases `desktop-personal` turns.

Studio shows the refusal as "Only the person who started this turn can steer
it. Queue your message instead." Older Studio builds show the controller's
message for the same refusal. A turn holding device grants follows the same
rule (Architecture.md, Device Grants).
