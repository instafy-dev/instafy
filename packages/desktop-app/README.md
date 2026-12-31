# Instafy Studio Desktop App (Electron)

This package wraps the Instafy Studio web app in an Electron shell. The macOS build requires macOS 13 or later on Apple silicon.

## Desktop-only features (minimal parity)

- **Notifications**: the Studio UI can call `window.instafyDesktop.notify(...)`.
- **BYOC (Bring Your Own Credentials)**: in the Credits panel, the desktop app can import your local `~/.codex/auth.json` and upload it to the controller (`POST /me/credentials/codex`).
- **Local voice host lifecycle**: the desktop app now treats the shared local speech service and local provider host as an explicit per-machine capability. After the user enables `Enable on this Mac`, Desktop starts and supervises that host automatically. Normal desktop voice use should not require a separate `pnpm dev:speech-service`.
- **Managed transcription install**: on a clean machine, Desktop now auto-installs `uv`, Python, and the transcription runtime into Instafy-managed app data the first time the opted-in local voice host needs them. Desktop now also ships the pinned `uv` installer inside the app bundle, then keeps that installer plus the uv package cache inside the same speech-home so repairs and reinstalls stay app-owned instead of leaning on global caches. The in-app `Repair Desktop host` action remains as the explicit fallback if that managed setup ever drifts.
- **Managed transcription removal**: when Desktop hosting is turned off, the same shared speech card now offers `Remove downloaded runtime` so users can delete the managed uv/Python/whisper/ffmpeg toolchain from Instafy app data instead of leaving it behind.
- **Local voice host smoke**: `pnpm --filter @instafy/desktop-app smoke:voice:host` now proves that launching Desktop is enough to bring the local speech host online.
- **Self-hosted runtime**: the “Connect your own machine” help dialog includes a start/stop button when running inside the desktop app.
  - The first time you start a runtime, the app may prompt you to select the `runtime-agent` binary (or set `INSTAFY_RUNTIME_AGENT_BIN`).

## Back and Forward

Use **⌘[** and **⌘]** on macOS or **Alt+Left** and **Alt+Right** on Windows and
Linux to move through Studio history in the current window. These shortcuts
stay within the current Studio document and leave keyboard input to editors,
dialogs and embedded browsers.

## Mac computer use

Select **Browser → This device**. If prompted,
choose **Connect your AI** to add a connection or **Choose AI** to use an existing one.
Confirm **Use for Octo**, then resume agent control. Your default AI stays the same.
When the agent is ready and tab sharing is off, choose **Instafy → Use a Mac App…**
in the Mac menu bar or **Use a Mac app…** in Browser settings.

- Choose **Instafy** to share selected buttons in this **Studio** window. This
  works with macOS Accessibility off. The isolated preload matches visible buttons
  by their accessible labels and location in Studio. The agent can toggle the
  sidebar, split view and expanded browser, jump to the latest message or open
  the composer menu. The snapshot excludes chat text, drafts and embedded pages.
  Send, account settings and approval prompts are unavailable.
- For another supported app, open its window first. If Accessibility is off, choose
  **Request Access** and enable Instafy under
  **System Settings → Privacy & Security → Accessibility**.
  The setup sheet checks again when you return. You can cancel
  without sharing anything. Review the title carefully because this choice shares
  accessible text and controls in that window.

Choose **Allow for 5 Minutes** to replace browser tools for any agent you send
a task to on this device’s browser connection. Try asking Octo to collapse the
Instafy sidebar and report the new button label, or replace and read back text in
a scratch TextEdit document. Choose **Allow Once** for each action. **Stop** or
leaving the prompt unanswered for 30 seconds ends access. **Stop Mac Access** in
the menu bar ends access at any time. **Pause** also disconnects the agent.
See [supported apps, button labels and limits](../../docs/Personal-Browser.md#mac-computer-use).

Building on macOS requires the Swift compiler from Xcode or Command Line Tools.

Run `pnpm --filter @instafy/desktop-app smoke:mac:studio` on a Mac with a desktop
session. It uses the real sandboxed preload, a local test page, an isolated profile
and scripted approvals. It checks sidebar presses, excluded content, hidden and
replaced buttons, denial, Stop and reload. It needs no account, model or
Accessibility grant.

Run `pnpm --filter @instafy/desktop-app smoke:mac:setup` to test the first-use
sheet, denial, Settings failure, cancellation and recovery in real Electron with
simulated permission responses. It needs no Accessibility grant and changes no settings.

Run `pnpm --filter @instafy/desktop-app smoke:mac:computer-use` on a Mac with a
desktop session and Accessibility access. The smoke uses an isolated profile, a new
TextEdit instance, a temporary document and scripted decisions in the test process.
It runs the helper’s read-only self-test, checks access before approval, edits and reads the document through Electron,
rejects replay, and checks Stop and Pause. No account or model is required.

For the same test through the embedded Codex runtime, build the code-mode host as
described in [DEV_SETUP.md](../../DEV_SETUP.md). Run
`cargo test --locked --manifest-path packages/runtime-agent/Cargo.toml --test proxy_retry_budget --no-run`.
Set `INSTAFY_MAC_SMOKE_TEST_BIN` to the absolute path of the test executable Cargo
prints when running the smoke. A local proxy fixture scripts the model's calls.

## Location permission

Studio's window session has its own permission handler (`src/studioPermissions.ts`). Geolocation is allowed only
for Studio's own top frame on the app origin: on Windows and Linux the first request shows one native question ("Allow Instafy to use
your location?"), and the answer (Allow or Don't Allow) is remembered in `desktop-config.json` under
`studioLocationConsent`, tied to the Studio origin. Later requests follow it without asking. Geolocation from any
subframe (every site preview) or any other origin is always denied; sites get location only through Studio's
broker, which shows which site received it. Any other permission asked for by a frame inside a Studio window gets
only fullscreen, clipboard writes and pointer lock (no notifications, storage access, camera or sensors). Studio's
own top frame and windows that are not Studio's keep Electron's default.

On macOS the app does not ask its own question: macOS Location Services asks the person once, with the app's
location usage string, and keeps the answer (`locationPermissionStatus()` returns `"system"`). The menu item and
Studio's settings point to System Settings ▸ Privacy & Security ▸ Location Services there. Subframes are still denied.

To reset the answer on Windows: **File ▸ Location Permission…**, or from Studio via
`window.instafyDesktop.resetLocationPermission()` (`locationPermissionStatus()` reads it). There is no way to grant
it except the native question. On Linux the default menu is kept, so use Studio's settings or delete
`studioLocationConsent` from `desktop-config.json` in the app's user-data folder.

`pnpm --filter @instafy/desktop-app smoke:studio:permissions` proves the policy in real Electron.

## Run locally

1. Start the frontend in another terminal:

```bash
pnpm dev:prod
```

2. Launch Electron:

```bash
pnpm --filter @instafy/desktop-app start
```

On macOS, the launcher now opens a patched temporary app bundle so Bluetooth scans can use a
real app-bundle `Info.plist` instead of the stock Electron bundle metadata.

Closing the last Studio window on macOS leaves the app running. Starting it again reopens
a window in the same process. After a full quit, macOS can still send a Dock or Finder
reopen to the exiting process. For up to 20 seconds, a small helper in the installed app
watches for that activation and reopens Studio once the old process has exited. It skips
updates and custom profiles. If Studio does not appear, wait for the process to exit before
opening it again so two copies do not write to the same profile.

If you want to point the desktop app at production (no local server needed):

```bash
INSTAFY_APP_URL=https://prod.instafy.dev pnpm --filter @instafy/desktop-app start
```

If you need to disable desktop-managed local voice hosting during debugging:

```bash
INSTAFY_DESKTOP_DISABLE_LOCAL_VOICE_HOST=1 pnpm --filter @instafy/desktop-app start
```

When you want to prove the Desktop-managed local voice host without launching the full Studio dev stack, run:

```bash
pnpm --filter @instafy/desktop-app smoke:voice:host
```

That command:

- builds the desktop app
- launches an isolated Electron instance against a tiny local fixture page
- waits for the preload bridge to report both Desktop voice services healthy
- verifies the actual local speech and provider health endpoints
- then shuts the app down cleanly

When you want to prove the clean first-run install path specifically, run:

```bash
pnpm --filter @instafy/desktop-app smoke:voice:host:bootstrap
```

That command:

- launches an isolated Electron instance with a fresh managed speech home
- forces the local speech host to use only the managed toolchain
- waits for Desktop itself to install and warm the managed runtime
- proves the local voice host becomes healthy without a manual repair click

For Chromium/Playwright debugging, extra Electron flags now pass through `start`:

```bash
INSTAFY_APP_URL=https://instafy.dev/studio pnpm --filter @instafy/desktop-app start -- --remote-debugging-port=9337
```

For automation or smoke runs, launch an isolated instance so it does not conflict with a normal
desktop session:

```bash
INSTAFY_APP_URL=https://instafy.dev/studio \
INSTAFY_DESKTOP_ALLOW_MULTIPLE_INSTANCES=1 \
INSTAFY_DESKTOP_USER_DATA_DIR=/tmp/instafy-desktop-smoke \
pnpm --filter @instafy/desktop-app start -- \
  --allow-multiple-instances \
  --remote-debugging-port=9337
```

Product-specific native integrations are statically composed by private
distributions. The public desktop package contains only the generic extension
registry and IPC method; it does not discover plugins or require private
integration source during a public build.

You can override the URL Electron loads:

```bash
INSTAFY_APP_URL=https://prod.instafy.dev pnpm --filter @instafy/desktop-app start
```

## Building behind a proxy

Desktop builds download the bundled speech bootstrap installers through `HTTP_PROXY`,
`HTTPS_PROXY`, and `NO_PROXY` when configured (lowercase names take precedence).
Without proxy configuration they connect directly. This works on Node 20 without a
global fetch override or Node startup flags; normal TLS verification and the checked-in
installer SHA-256 trust anchors remain required. The downloader closes its own connections
on success or failure and does not change networking for the running Desktop app.

The focused downloader tests run with `node --test test/speech-bootstrap-proxy.test.mjs`
from this package. They need OpenSSL to generate an ephemeral local HTTPS certificate;
all proxy fixtures use loopback connections and need no external service or credentials.

## Notarization retry checks

Notarization retries use transport failures reported in the error message, never
stack-trace paths or line numbers. Numeric 502/503/504 messages must identify an
HTTP response or status code; unrelated file paths and submission IDs do not make
an invalid bundle or authentication rejection retryable. Existing attempt limits,
deadlines and retry backoff remain unchanged.

Run the focused, credential-free tests from this package without building Desktop:

```bash
NOTARIZE_BACKOFF_MS=1 node --test test/notarize.test.mjs test/notarize-bounds.test.mjs
```

The short backoff applies only to this test invocation. Its injected notarization
functions do not contact Apple, sign an app or publish an artifact.

## Building the runtime binary (dev)

The desktop runtime launcher expects a locally-built `runtime-agent` binary:

```bash
cargo build --manifest-path packages/runtime-agent/Cargo.toml
```

That build refuses Codex turns on code-mode-only models, because it has no `codex-code-mode-host`
next to it. To run those turns, build the host as well; [DEV_SETUP.md](../../DEV_SETUP.md) shows how.

If the desktop app can’t find it automatically, set `INSTAFY_RUNTIME_AGENT_BIN` or select it when prompted.
