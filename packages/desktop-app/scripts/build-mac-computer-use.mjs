import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The development app runs the same helper that electron-builder puts in Contents/Helpers.
if (process.platform === "darwin") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  mkdirSync(new URL("../build/", import.meta.url), { recursive: true });
  execFileSync("xcrun", [
    "swiftc", "-O", "-target", `${arch}-apple-macosx13.0`,
    "native/mac-computer-use.swift", "-o", "build/instafy-computer-use",
  ], { cwd: root, stdio: "inherit" });
}
