/// <reference lib="dom" />
import { ipcRenderer } from "electron";
import type { SetupStatus } from "./macComputerUseSetup";

// Only the bundled sheet gets this preload. No API is exposed to page JS.
const messages: Record<SetupStatus, [string, string]> = {
  missing: ["Access needed", "We’ll test access automatically using only Instafy. Setup closes after five minutes."],
  denied: ["Access is off", "No window is shared. You can retry or cancel. Setup closes after five minutes."],
  "settings-error": ["Open Settings manually", "Use the path above to open Accessibility. You can also cancel and try again later."],
  failed: ["Test failed", "Check the switch in Settings and try the test again. If it still fails, quit and reopen Instafy."],
  ready: ["Ready", "Test passed. Next, review the window in Instafy. Nothing has been shared yet."],
};

window.addEventListener("DOMContentLoaded", () => {
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
  const primary = button("primary");
  let requested = false;
  function send(action: string) { ipcRenderer.send("mac-setup:action", action); }
  primary.onclick = () => send(requested ? "settings" : "request");
  for (const action of ["cancel", "settings", "test"]) button(action).onclick = () => send(action);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") send("cancel");
  });
  ipcRenderer.on("mac-setup:status", (_, data: { status: SetupStatus; requested: boolean; appName: string }) => {
    const { status, appName } = data;
    requested = data.requested;
    const [label, hint] = messages[status];
    document.body.dataset.status = status;
    document.getElementById("app-name")!.textContent = appName;
    document.getElementById("label")!.textContent = label;
    document.getElementById("hint")!.textContent = hint;
    primary.textContent = status === "ready" ? "Continuing…" : requested ? "Open Settings" : "Request Access";
    primary.disabled = button("test").disabled = button("settings").disabled = status === "ready";
  });
});
