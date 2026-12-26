import { defineConfig, devices } from "@playwright/test";

const PORT = 5_204;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function resolveBrowserChannel(): "chrome" | "chromium" | undefined {
  const value = (process.env.PLAYWRIGHT_BROWSER_UI_CHANNEL ?? "").trim();
  if (value === "") {
    return undefined;
  }
  if (value === "chrome" || value === "chromium") {
    return value;
  }
  throw new Error(
    "PLAYWRIGHT_BROWSER_UI_CHANNEL must be either chrome or chromium when set",
  );
}

const BROWSER_CHANNEL = resolveBrowserChannel();

/**
 * Required, synthetic browser-component coverage.
 *
 * These specs mount real production UI components in Chromium, but stub their
 * data and transport edges. They intentionally do not claim full Shared
 * Browser, controller, authentication, or runtime end-to-end coverage.
 * Keep this allowlist explicit so adding an environment-gated component spec
 * cannot silently broaden or weaken the required CI lane.
 */
const REQUIRED_BROWSER_UI_SPECS = [
  "browser-agent-tabs.spec.ts",
  "browser-approval-feedback.spec.ts",
  "browser-chrome-mobile-layout.spec.ts",
  "browser-cobrowsing-ui.spec.ts",
  "browser-cursor-overlay.spec.ts",
  "browser-live-proof.spec.ts",
  "browser-pause-continue.spec.ts",
  "browser-transport-switch.spec.ts",
  "browser-recovery.spec.ts",
  "browser-keyboard-status.spec.ts",
  "chat-file-change-pending-width.spec.ts",
  "choice-question.spec.ts",
  "code-editor.spec.ts",
  "conversation-notification-read.spec.ts",
  "conversation-surfaces.spec.ts",
  "composer-panels.spec.ts",
  "corner-radius.spec.ts",
  "suggestion-browser-menus.spec.ts",
  "queue-composer.spec.ts",
  "login-keyboard.spec.ts",
  "cli-login-layout.spec.ts",
  "search-keyboard.spec.ts",
  "mobile-sidebar-keyboard.spec.ts",
  "mobile-editor-dialogs.spec.ts",
  "mobile-sidebar-safe-area.spec.ts",
  "mobile-thumb-navigation.spec.ts",
  "notification-preferences.spec.ts",
  "octo-hatchling.spec.ts",
  "organization-rail-reorder.spec.ts",
  "plan-chips.spec.ts",
  "preview-card-responsive.spec.ts",
  "run-failure-block.spec.ts",
  "run-stop-control.spec.ts",
  "shared-browser-approval-responsive.spec.ts",
  "shared-browser-expanded-safe-area.spec.ts",
  "shared-browser-focused-editable.spec.ts",
  "shared-browser-sessions-responsive.spec.ts",
  "studio-history-navigation.spec.ts",
  "settings-history-scroll.spec.ts",
  "segmented-control-responsive.spec.ts",
  "studio-history-controls.spec.ts",
  "status-feedback.spec.ts",
  "thread-spine-surface.spec.ts",
  "toast-view-bar-clearance.spec.ts",
  "turn-activity-line.spec.ts",
  "typing-agent-stack.spec.ts",
];

export default defineConfig({
  testDir: "./tests/playwright/component",
  testMatch: REQUIRED_BROWSER_UI_SPECS,
  forbidOnly: true,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  // Required cases run serially. Leave room for startup and teardown while
  // bounding the complete lane without extending any individual test. At 227
  // cases the serial run took 17-20 min on hosted runners, so 20 min stopped
  // passing runs short; 30 min still fits the job's 40. CI now runs the lane
  // in two parts (`--shard`), each well inside this budget.
  globalTimeout: 1_800_000,
  outputDir: "test-results/browser-ci/browser-ui",
  reporter: [
    ["list"],
    ["./scripts/required-browser-reporter.mjs", { lane: "browser-ui" }],
  ],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: BASE_URL,
    // CI leaves this unset and uses the workflow-installed Playwright
    // Chromium. Developers may select one of the two validated installed
    // Chromium channels for the same real-browser proof.
    channel: BROWSER_CHANNEL,
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: {
    command:
      `pnpm exec vite --config ./vite.ci-ui.config.ts ` +
      `--host 127.0.0.1 --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
