#!/bin/bash
# From a checkout with the frontend dependencies installed, on a Mac with Xcode 26 and iOS 26.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
simulator=
cleanup() {
  if [[ -n $simulator ]]; then
    xcrun simctl shutdown "$simulator" || true
    xcrun simctl delete "$simulator"
  fi
  rm -r "$work"
}
trap cleanup EXIT

# Keep the real shell and its plugin paths. Never replace a developer's dist,
# embedded app, simulator data or local Capacitor settings with the fixture.
git ls-files -z packages/frontend/{package.json,capacitor.config.ts,ios} |
  tar -cf - --null -T - | tar -xf - -C "$work"
app="$work/packages/frontend"
ln -s "$PWD/node_modules" "$work/node_modules"
cd packages/frontend
ln -s "$PWD/node_modules" "$app/node_modules"
fixture=tests/fixtures/conversation-view-tabs
unset INSTAFY_REVIEW_BASELINE_SRC
node --input-type=module - "$fixture" "$app/dist" <<'NODE'
import { build } from "vite";
const [, , fixture, outDir] = process.argv;
await build({
  configFile: fixture + "/vite.config.ts",
  build: { outDir, copyPublicDir: false, rollupOptions: { input: fixture + "/index.html" } },
});
NODE
cd "$app"
mv "dist/$fixture/index.html" dist/index.html
unset INSTAFY_CAPACITOR_IOS_PATH INSTAFY_CAPACITOR_EXTRA_PLUGINS CAPACITOR_LIVE_UPDATE_PUBLIC_KEY
node_modules/.bin/cap copy ios

# Use the Xcode 26.3 simulator SDK on hosted Macs when available. Xcode
# 26.6 with iOS 26.5 can time out launching even this offline fixture.
runtime=com.apple.CoreSimulator.SimRuntime.iOS-26-2
if [[ ${GITHUB_ACTIONS:-} == true && -d /Applications/Xcode_26.3.app ]] &&
    xcrun simctl list runtimes available -j | jq -e --arg id "$runtime" 'any(.runtimes[]; .identifier == $id)' >/dev/null; then
  export DEVELOPER_DIR=/Applications/Xcode_26.3.app/Contents/Developer
else
  runtime=
fi
xcodebuild -version
xcodebuild build-for-testing -project ios/App/App.xcodeproj -scheme App -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$work/derived" -skipPackageUpdates ARCHS="$(uname -m)" COMPILER_INDEX_STORE_ENABLE=NO

# The frame probe runs in WebKit. Avoid encoding a full-screen
# movie on the hosted Mac while measuring a 200 ms transition.
plan=("$work/derived/Build/Products/"*.xctestrun)
plutil -replace AppUITests.PreferredScreenCaptureFormat -string screenshots "${plan[@]}"
simulator=$(xcrun simctl create "Instafy chat $$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro ${runtime:+"$runtime"})
xcrun simctl bootstatus "$simulator" -b
TEST_RUNNER_INSTAFY_IOS_CHAT_FIXTURE=1 xcodebuild test-without-building \
  -xctestrun "${plan[@]}" -destination "id=$simulator" \
  -resultBundlePath "$work/chat.xcresult" -parallel-testing-enabled NO \
  -only-testing:AppUITests/InstafyKeyboardRotationTests \
  -only-testing:AppUITests/AppUITests/testLongChatKeyboard
# An empty -only-testing selection or a skipped XCTest is not coverage.
xcrun xcresulttool get test-results tests --path "$work/chat.xcresult" |
  jq -e 'any(.. | objects; .name == "testLongChatKeyboard()" and .result == "Passed")'
