import { ipcRenderer } from "electron";
import type { DesktopUpdaterDownloadProgress } from "./desktopUpdaterProgress";

window.addEventListener("DOMContentLoaded", () => {
  const bar = document.querySelector("progress")!;
  const label = document.querySelector("h1")!;
  const percent = document.querySelector("output")!;
  const detail = document.querySelector("p")!;
  const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  ipcRenderer.on("instafy:updateProgress", (_, progress: DesktopUpdaterDownloadProgress) => {
    const { percent: value, transferredBytes, totalBytes } = progress;
    if (value >= 100) {
      label.textContent = "Preparing update…";
      percent.textContent = "";
      bar.removeAttribute("value");
      detail.textContent = "Instafy is checking the download before it can restart.";
      return;
    }
    if (value > 0 || totalBytes > 0) {
      percent.textContent = Math.floor(value) + "%";
      bar.value = value;
    }
    if (totalBytes > 0) {
      detail.textContent = megabytes(transferredBytes) + " of " + megabytes(totalBytes) + " MB";
    }
  });
  document.querySelector("button")!.addEventListener("click", () => window.close());
  window.addEventListener("keydown", event => {
    if (event.key === "Escape") window.close();
  });
});
