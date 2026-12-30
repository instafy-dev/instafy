import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Only the app's own page uses the phone apps' native side (docs/Capacitor.md, "The app's own
 * page"). The rules are native code, and no pull-request check builds the phone apps, so this
 * test keeps them wired in: Capacitor at a version that answers only the app's own page, the iOS
 * shell's handlers, camera answer and page dialogs behind the same check, and the frame rules on
 * both phones.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..", "..", "..");
const read = (...segments: string[]) => fs.readFileSync(path.join(frontendRoot, ...segments), "utf8");

const appDelegate = read("ios", "App", "App", "AppDelegate.swift");
const framePolicyPlugin = read("ios", "App", "App", "InstafyFramePolicyPlugin.swift");
const xcodeProject = read("ios", "App", "App.xcodeproj", "project.pbxproj");
const androidSources = ["android", "app", "src", "main", "java", "dev", "instafy", "studio"];
const mainActivity = read(...androidSources, "MainActivity.java");
const webViewClient = read(...androidSources, "InstafyWebViewClient.java");

/** The body of the Swift function whose declaration starts with `signature`, up to its closing brace. */
function swiftFunction(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0) {
    throw new Error(`AppDelegate.swift no longer declares ${signature}`);
  }
  const end = source.indexOf("\n    }\n", start);
  return source.slice(start, end < 0 ? undefined : end);
}

/** The first line of a function's body that is neither blank nor a comment. */
function firstStatement(body: string): string | undefined {
  const open = body.search(/\{\s*\n/);
  return body
    .slice(open + 1)
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("//"));
}

/** Studio's own source files under src/, tests left out. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Major and minor of a version such as "8.7.2" or a range such as "^8.7.2". */
function majorMinor(version: string): [number, number] {
  const match = version.match(/^\^?(\d+)\.(\d+)\.\d+$/);
  if (!match) {
    throw new Error(`Unexpected version ${version}`);
  }
  return [Number(match[1]), Number(match[2])];
}

function atLeast87(version: string): boolean {
  const [major, minor] = majorMinor(version);
  return major > 8 || (major === 8 && minor >= 7);
}

describe("the phone apps' native side answers only the app's own page", () => {
  it("uses Capacitor 8.7 or later on both phones", () => {
    const manifest = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const name of ["@capacitor/core", "@capacitor/cli", "@capacitor/ios", "@capacitor/android"]) {
      const range = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name] ?? "";
      expect(atLeast87(range), `${name} ${range}`).toBe(true);
    }
    const swiftPackage = read("ios", "App", "CapApp-SPM", "Package.swift");
    const pinned = swiftPackage.match(/capacitor-swift-pm\.git", exact: "([\d.]+)"/)?.[1] ?? "";
    expect(atLeast87(pinned), `capacitor-swift-pm ${pinned}`).toBe(true);
  });

  it("checks the page before any of the iOS shell's own handlers runs", () => {
    const handler = swiftFunction(appDelegate, "func userContentController(");
    expect(firstStatement(handler)).toBe("guard isOwnPage(message.frameInfo, of: message.webView) else {");
  });

  it("answers camera and microphone requests only for the app's own page on iOS", () => {
    const answer = swiftFunction(appDelegate, "requestMediaCapturePermissionFor origin");
    expect(firstStatement(answer)).toBe("guard isOwnPage(frame, of: webView),");
  });

  it("shows the page's alert, confirm and prompt only for the app's own page on iOS", () => {
    // Without them confirm() answers false at once and Studio's "Are you sure?" steps do nothing.
    for (const dialog of [
      "runJavaScriptAlertPanelWithMessage message",
      "runJavaScriptConfirmPanelWithMessage message",
      "runJavaScriptTextInputPanelWithPrompt prompt",
    ]) {
      expect(firstStatement(swiftFunction(appDelegate, dialog)), dialog).toBe(
        "guard isOwnPage(frame, of: webView) else {",
      );
    }
  });

  it("puts the frame rules in place on both phones", () => {
    expect(appDelegate).toContain("bridge?.registerPluginInstance(InstafyFramePolicyPlugin())");
    expect(framePolicyPlugin).toContain("let cancels = InstafyOwnPage.cancelsLoad(");
    expect(xcodeProject).toContain("/* InstafyOwnPage.swift in Sources */,");
    expect(xcodeProject).toContain("/* InstafyFramePolicyPlugin.swift in Sources */,");
    // After super.onCreate, which makes the bridge.
    const created = mainActivity.indexOf("super.onCreate(");
    const installed = mainActivity.indexOf("InstafyWebViewClient.install(getBridge());");
    expect(created).toBeGreaterThan(-1);
    expect(installed).toBeGreaterThan(created);
    expect(webViewClient).toContain("return keepOutOfFrames(super.shouldInterceptRequest(view, request));");
    expect(webViewClient).toContain("return keepOutOfFrames(bridge.getLocalServer().shouldInterceptRequest(request));");
    expect(webViewClient).toContain("if (!InstafyFramePolicy.mayNavigate(");
  });

  it("keeps every frame Studio shows from moving the app's own page", () => {
    let frames = 0;
    for (const file of sourceFiles(path.join(frontendRoot, "src"))) {
      const name = path.relative(frontendRoot, file);
      const source = fs.readFileSync(file, "utf8");
      expect(source.includes("allow-top-navigation"), name).toBe(false);
      expect(/createElement\(\s*["'`]iframe["'`]\s*\)/.test(source), name).toBe(false);
      if (!file.endsWith(".tsx")) {
        continue;
      }
      for (const match of source.matchAll(/<iframe\b/g)) {
        const ends = [source.indexOf("/>", match.index), source.indexOf("</iframe>", match.index)].filter((i) => i > 0);
        expect(source.slice(match.index, Math.min(...ends)), name).toMatch(/\ssandbox=/);
        frames += 1;
      }
    }
    expect(frames).toBeGreaterThan(0);
  });
});
