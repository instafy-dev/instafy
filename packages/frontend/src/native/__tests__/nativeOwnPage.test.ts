import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Only the app's own page uses the phone apps' native side (docs/Capacitor.md, "The app's own
 * page"). The rules are native code, and no pull-request check builds the phone apps, so this
 * test keeps them wired in: Capacitor at a version that answers only the app's own page, the iOS
 * shell's handlers and camera answer behind the same check, and the page's dialogs and the frame
 * rules on both phones.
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
const chromeClient = read(...androidSources, "InstafyWebChromeClient.java");
const onCreate = () => statements(functionBody(mainActivity, "protected void onCreate("));

/**
 * The body of the Swift function or Java method whose declaration starts with `signature`, up to its
 * closing brace.
 */
function functionBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0) {
    throw new Error(`Nothing is declared as ${signature}`);
  }
  const end = source.indexOf("\n    }\n", start);
  return source.slice(start, end < 0 ? undefined : end);
}

/** The lines of a function's body that are neither blank nor a comment, trimmed. */
function statements(body: string): string[] {
  const open = body.search(/\{\s*\n/);
  return body
    .slice(open + 1)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"));
}

/** The first line of a function's body that is neither blank nor a comment. */
function firstStatement(body: string): string | undefined {
  return statements(body)[0];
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
    const handler = functionBody(appDelegate, "func userContentController(");
    expect(firstStatement(handler)).toBe("guard isOwnPage(message.frameInfo, of: message.webView) else {");
  });

  it("answers camera and microphone requests only for the app's own page on iOS", () => {
    const answer = functionBody(appDelegate, "requestMediaCapturePermissionFor origin");
    expect(firstStatement(answer)).toBe("guard isOwnPage(frame, of: webView),");
  });

  it("shows the page's alert, confirm and prompt only for the app's own page on iOS", () => {
    // Without them confirm() answers false at once and Studio's "Are you sure?" steps do nothing.
    for (const dialog of [
      "runJavaScriptAlertPanelWithMessage message",
      "runJavaScriptConfirmPanelWithMessage message",
      "runJavaScriptTextInputPanelWithPrompt prompt",
    ]) {
      expect(firstStatement(functionBody(appDelegate, dialog)), dialog).toBe(
        "guard isOwnPage(frame, of: webView) else {",
      );
    }
  });

  it("shows the page's alert, confirm and prompt only for the app's own page on Android", () => {
    // Capacitor's dialogs don't say which page asks, so one from a frame could pass for the app's own.
    // Unlike Swift's guard, Java's if needn't leave the method, so the return is checked too.
    for (const dialog of ["public boolean onJsAlert(", "public boolean onJsConfirm(", "public boolean onJsPrompt("]) {
      expect(statements(functionBody(chromeClient, dialog)).slice(0, 3), dialog).toEqual([
        "if (!InstafyFramePolicy.mayShowDialog(bridge.getAppUrl(), url)) {",
        "return answerUnseen(result);",
        "}",
      ]);
    }
    expect(statements(functionBody(chromeClient, "private static boolean answerUnseen("))).toEqual([
      "result.cancel();",
      "return true;",
    ]);
    expect(statements(functionBody(chromeClient, "static void install("))).toEqual([
      "bridge.getWebView().setWebChromeClient(new InstafyWebChromeClient(bridge));",
    ]);
    // In onCreate, after super.onCreate makes the bridge: the client registers for activity results,
    // which an activity allows only before it starts.
    const created = onCreate().indexOf("super.onCreate(savedInstanceState);");
    expect(created).toBeGreaterThan(-1);
    expect(onCreate().indexOf("InstafyWebChromeClient.install(getBridge());")).toBeGreaterThan(created);
  });

  it("puts the frame rules in place on both phones", () => {
    expect(appDelegate).toContain("bridge?.registerPluginInstance(InstafyFramePolicyPlugin())");
    expect(framePolicyPlugin).toContain("let cancels = InstafyOwnPage.cancelsLoad(");
    expect(xcodeProject).toContain("/* InstafyOwnPage.swift in Sources */,");
    expect(xcodeProject).toContain("/* InstafyFramePolicyPlugin.swift in Sources */,");
    // In onCreate, after super.onCreate, which makes the bridge.
    const created = onCreate().indexOf("super.onCreate(savedInstanceState);");
    expect(created).toBeGreaterThan(-1);
    expect(onCreate().indexOf("InstafyWebViewClient.install(getBridge());")).toBeGreaterThan(created);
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
