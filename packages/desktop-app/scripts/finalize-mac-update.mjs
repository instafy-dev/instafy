import fs from "node:fs";

// electron-builder writes the macOS version to Info.plist only. Installed
// electron-updater clients compare the feed minimum to os.release() (Darwin).
const feed = new URL("../release/latest-mac.yml", import.meta.url);
if (process.platform === "darwin" && fs.existsSync(feed)) {
  const metadata = fs.readFileSync(feed, "utf8");
  if (!/^minimumSystemVersion:/m.test(metadata)) {
    fs.appendFileSync(feed, "\nminimumSystemVersion: 22.0.0\n"); // macOS 13
  }
}
