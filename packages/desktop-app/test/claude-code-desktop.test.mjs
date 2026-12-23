import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Desktop's side of local-engine turns (docs/Local-Engine-Turns.md, 4.1-4.5).
// No test here runs a real claude: the "program" is an empty file that is
// only ever looked at, and every login shell is a fake script.

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const registry = require(path.join(packageRoot, "dist/desktopExtensionRegistry.js"));
const trust = require(path.join(packageRoot, "dist/desktopControllerTrust.js"));

// The module has no build entry of its own, so load its TypeScript sources
// the way personal-browser-agent-tabs.test.mjs loads personalBrowserHost.ts.
const loadedSources = new Map();
function loadSource(file) {
  const cached = loadedSources.get(file);
  if (cached) {
    return cached.exports;
  }
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const module = { exports: {} };
  loadedSources.set(file, module);
  const localRequire = (specifier) => {
    if (!specifier.startsWith(".")) {
      return require(specifier);
    }
    const base = path.resolve(path.dirname(file), specifier);
    for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(candidate)) {
        return loadSource(candidate);
      }
    }
    throw new Error(`Cannot resolve ${specifier} from ${file}`);
  };
  vm.runInThisContext(
    `(function (exports, require, module, __filename, __dirname) {${outputText}\n})`,
    { filename: file },
  )(module.exports, localRequire, module, file, path.dirname(file));
  return module.exports;
}

const claudeCode = loadSource(path.join(packageRoot, "src/claudeCode/index.ts"));
const detection = loadSource(path.join(packageRoot, "src/claudeCode/detect.ts"));
const validation = loadSource(path.join(packageRoot, "src/claudeCode/validate.ts"));
const consent = loadSource(path.join(packageRoot, "src/claudeCode/consent.ts"));

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONTROLLER = "https://controller.instafy.dev";
// Only ever a key here; nothing contacts it.
const OTHER_CONTROLLER = "http://127.0.0.1:18788";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROXY_WITH_PASSWORD = "http://person:proxy-password@proxy.corp.example:3128";
const NOW = new Date("2026-11-13T12:00:00.000Z");
const GRANT_KEYS = [
  "INSTAFY_CLAUDE_CODE_BIN",
  "INSTAFY_CLAUDE_CODE_PATH",
  "INSTAFY_CLAUDE_CODE_USER_ID",
  "INSTAFY_CLAUDE_CODE_ENV_JSON",
  "INSTAFY_CLAUDE_CODE_LOGINS_JSON",
];
// Every key a method may answer with: the shape Studio parses
// (packages/frontend/src/features/claudeCode/claudeCodeDesktop.ts), and
// each login's in `logins` (docs/Local-Engine-Turns.md 11.19).
const STATUS_KEYS = [
  "supported",
  "found",
  "path",
  "consented",
  "problem",
  "candidatePath",
  "candidateProblem",
  "shellSetting",
  "logins",
];
const LOGIN_KEYS = ["id", "folder", "problem"];
// The person's Claude Code logins, as the controller names them (11.19).
const LOGIN_1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const LOGIN_2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const LOGIN_3 = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
// What Use Claude Code on this computer passes for the first login, named as Studio names it.
const FIRST_LOGIN = Object.freeze({ loginId: LOGIN_1, label: "Claude Code" });
const PICK_FOLDER_TEXT = "Choose the Claude Code folder you signed in to";

const tempRoots = [];
after(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeExecutable(file, contents) {
  fs.writeFileSync(file, contents);
  fs.chmodSync(file, 0o755);
}

function makeFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-claude-code-")));
  tempRoots.push(root);
  const home = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const otherBinDir = path.join(root, "other-bin");
  const shellDir = path.join(root, "shells");
  const workspace = path.join(root, "workspace");
  for (const dir of [home, binDir, otherBinDir, shellDir, workspace]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o755);
  }
  // Stand-ins that are only ever looked at, never run.
  const claude = path.join(binDir, "claude");
  writeExecutable(claude, "#!/bin/sh\nexit 0\n");
  const otherClaude = path.join(otherBinDir, "claude");
  writeExecutable(otherClaude, "#!/bin/sh\nexit 0\n");
  // The places the login shells name for CLAUDE_CONFIG_DIR and
  // NODE_EXTRA_CA_CERTS (D26): only this user can change the first two.
  const configDir = path.join(home, ".claude-work");
  fs.mkdirSync(configDir);
  fs.chmodSync(configDir, 0o700);
  // The folder of another login the person signed in to (11.19).
  const secondConfigDir = path.join(home, ".claude-personal");
  fs.mkdirSync(secondConfigDir);
  fs.chmodSync(secondConfigDir, 0o700);
  const caFile = path.join(home, "corp-ca.pem");
  fs.writeFileSync(caFile, "fixture CA bundle\n");
  fs.chmodSync(caFile, 0o644);
  // Where a test moves the CA file; nothing is there at first.
  const movedCaFile = path.join(home, "corp-ca-renewed.pem");
  const sharedConfigDir = path.join(home, ".claude-shared");
  fs.mkdirSync(sharedConfigDir);
  fs.chmodSync(sharedConfigDir, 0o775);

  const envDump = path.join(root, "shell-env.txt");
  const cwdDump = path.join(root, "shell-cwd.txt");
  const sleeperPid = path.join(root, "sleeper.pid");
  // A quiet login shell whose PATH starts at `pathDir`, with these exports.
  const findingShell = (pathDir, exports) =>
    [
      "#!/bin/bash",
      `export PATH=${JSON.stringify(`${pathDir}:/usr/bin:/bin`)}`,
      ...Object.entries(exports).map(([key, value]) => `export ${key}=${value}`),
      'eval "$2"',
    ].join("\n");
  // A quiet login shell where `command -v` prints an alias, not a path, with these exports.
  const aliasShell = (pathValue, exports) =>
    [
      "#!/bin/bash",
      `export PATH=${JSON.stringify(pathValue)}`,
      ...Object.entries(exports).map(([key, value]) => `export ${key}=${value}`),
      "shopt -s expand_aliases",
      "alias claude='~/.claude/local/claude'",
      'eval "$2"',
    ].join("\n");
  const shells = {
    // A noisy login shell that finds the program and has all five D26 values.
    found: [
      "#!/bin/bash",
      'echo "Last login: Thu Nov 13 09:00:00 on ttys001"',
      // A forged marker without this run's nonce, and a forged value.
      'echo "<<instafy-detect-0123456789abcdef-bin>>"',
      'echo "/tmp/forged/claude"',
      "printf '\\033[32mnvm ready\\033[0m\\n'",
      `/usr/bin/env > ${JSON.stringify(envDump)}`,
      `pwd > ${JSON.stringify(cwdDump)}`,
      `export PATH=${JSON.stringify(`${binDir}:relative/bin:/usr/bin:/bin:/usr/bin`)}`,
      `export CLAUDE_CONFIG_DIR=${JSON.stringify(configDir)}`,
      `export HTTPS_PROXY=${JSON.stringify(PROXY_WITH_PASSWORD)}`,
      'export HTTP_PROXY="http://proxy.corp.example:3128"',
      'export NO_PROXY="localhost,.corp.example"',
      `export NODE_EXTRA_CA_CERTS=${JSON.stringify(caFile)}`,
      'export UNRELATED_SECRET="never-printed"',
      'eval "$2"',
      'echo "Saving session... completed."',
    ].join("\n"),
    // The same values, with another program first on PATH.
    foundOther: findingShell(otherBinDir, {
      CLAUDE_CONFIG_DIR: JSON.stringify(configDir),
      NODE_EXTRA_CA_CERTS: JSON.stringify(caFile),
    }),
    // The program, and none of the D26 values: Claude Code's usual folder.
    plain: findingShell(binDir, {}),
    // Another program, with a CA bundle that is not there any more.
    otherMissingCa: findingShell(otherBinDir, {
      NODE_EXTRA_CA_CERTS: JSON.stringify(path.join(home, "deleted-ca.pem")),
    }),
    // A quoted tilde stays as it is: not a full path.
    relativeConfig: findingShell(binDir, { CLAUDE_CONFIG_DIR: '"~/.claude-work"' }),
    // A configuration folder its group can change.
    sharedConfig: findingShell(binDir, { CLAUDE_CONFIG_DIR: JSON.stringify(sharedConfigDir) }),
    // A CA bundle that is not there any more.
    missingCa: findingShell(binDir, {
      NODE_EXTRA_CA_CERTS: JSON.stringify(path.join(home, "deleted-ca.pem")),
    }),
    // The same program, once the person stops exporting a CA bundle.
    configOnly: findingShell(binDir, { CLAUDE_CONFIG_DIR: JSON.stringify(configDir) }),
    // The same program and values as `found`, the CA bundle at its new place.
    movedCa: findingShell(binDir, {
      CLAUDE_CONFIG_DIR: JSON.stringify(configDir),
      HTTPS_PROXY: JSON.stringify(PROXY_WITH_PASSWORD),
      HTTP_PROXY: '"http://proxy.corp.example:3128"',
      NO_PROXY: '"localhost,.corp.example"',
      NODE_EXTRA_CA_CERTS: JSON.stringify(movedCaFile),
    }),
    // Another program, with a configuration folder its group can change.
    otherSharedConfig: findingShell(otherBinDir, {
      CLAUDE_CONFIG_DIR: JSON.stringify(sharedConfigDir),
    }),
    // `command -v` prints an alias, not a path.
    alias: [
      "#!/bin/bash",
      'echo "Welcome!"',
      'export PATH="/usr/bin:/bin"',
      "shopt -s expand_aliases",
      "alias claude='~/.claude/local/claude'",
      'eval "$2"',
    ].join("\n"),
    // ... and a shell function's bare name.
    function: [
      "#!/bin/bash",
      'export PATH="/usr/bin:/bin"',
      'claude() { echo "never run"; }',
      'eval "$2"',
    ].join("\n"),
    // An alias, with the two values that name a place (D26).
    aliasValues: aliasShell("/usr/bin:/bin", {
      CLAUDE_CONFIG_DIR: JSON.stringify(configDir),
      NODE_EXTRA_CA_CERTS: JSON.stringify(caFile),
    }),
    // The same alias once the person stops exporting a CA bundle, with a folder added to PATH.
    aliasConfigOnly: aliasShell("/opt/corp-tools/bin:/usr/bin:/bin", {
      CLAUDE_CONFIG_DIR: JSON.stringify(configDir),
    }),
    // The same alias, with a configuration folder its group can change.
    aliasSharedConfig: aliasShell("/usr/bin:/bin", {
      CLAUDE_CONFIG_DIR: JSON.stringify(sharedConfigDir),
    }),
    // The same alias, with a CA bundle that is not there any more.
    aliasMissingCa: aliasShell("/usr/bin:/bin", {
      NODE_EXTRA_CA_CERTS: JSON.stringify(path.join(home, "deleted-ca.pem")),
    }),
    // A shell that ignores its command: no markers at all.
    noMarkers: ["#!/bin/bash", 'echo "this shell ignores -c"', "exit 0"].join("\n"),
    // Hangs past the timeout, with a background job in its group.
    slow: [
      "#!/bin/bash",
      "/bin/sleep 30 &",
      `echo $! > ${JSON.stringify(sleeperPid)}`,
      "/bin/sleep 30",
    ].join("\n"),
    // Prints more than the output cap before its answer.
    chatty: [
      "#!/bin/bash",
      "/usr/bin/head -c 200000 /dev/zero | /usr/bin/tr '\\0' 'x'",
      'eval "$2"',
    ].join("\n"),
    unlisted: ["#!/bin/bash", 'eval "$2"'].join("\n"),
  };
  const shellPaths = {};
  for (const [name, script] of Object.entries(shells)) {
    shellPaths[name] = path.join(shellDir, name);
    writeExecutable(shellPaths[name], `${script}\n`);
  }
  const etcShells = path.join(root, "etc-shells");
  fs.writeFileSync(
    etcShells,
    [
      "# List of acceptable shells",
      ...Object.entries(shellPaths)
        .filter(([name]) => name !== "unlisted")
        .map(([, file]) => file),
      "",
    ].join("\n"),
  );
  return {
    root,
    home,
    binDir,
    otherBinDir,
    claude,
    otherClaude,
    configDir,
    secondConfigDir,
    caFile,
    movedCaFile,
    sharedConfigDir,
    workspace,
    shells: shellPaths,
    etcShells,
    envDump,
    cwdDump,
    sleeperPid,
  };
}

// The module's file system, except that the usual install locations outside
// the fixture never exist, whatever this computer has there.
const hermeticFs = {
  lstatSync(file) {
    if (file === "/opt/homebrew/bin/claude" || file === "/usr/local/bin/claude") {
      throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
    }
    return fs.lstatSync(file);
  },
  readlinkSync: (file) => fs.readlinkSync(file),
  realpathSync: (file) => fs.realpathSync(file),
  accessSync: (file, mode) => fs.accessSync(file, mode),
};

function shellOptions(fixture, shell, overrides = {}) {
  return {
    shell,
    homeDir: fixture.home,
    user: "fixture-user",
    lang: "en_US.UTF-8",
    etcShellsPath: fixture.etcShells,
    // Detect's own limit: a loaded machine can take seconds to start a
    // login shell, and no test here waits for it to run out.
    timeoutMs: detection.CLAUDE_CODE_DETECT_TIMEOUT_MS,
    // Never the real ~/.local/bin, /opt/homebrew/bin or /usr/local/bin.
    lstat: () => {
      throw Object.assign(new Error("not here"), { code: "ENOENT" });
    },
    ...overrides,
  };
}

function memoryConsents(initial = {}) {
  let data = structuredClone(initial);
  return {
    read: () => structuredClone(data),
    write: (next) => {
      data = structuredClone(next);
    },
  };
}

function fakeDialogs({ answer = 0, pick = null, folder = null } = {}) {
  const dialogs = {
    shown: [],
    picks: 0,
    folderPicks: [],
    answer,
    pick,
    folder,
    async showMessageBox(options) {
      dialogs.shown.push(options);
      return dialogs.answer;
    },
    async pickFile() {
      dialogs.picks += 1;
      return dialogs.pick;
    },
    async pickFolder(options) {
      dialogs.folderPicks.push(options);
      return dialogs.folder;
    },
  };
  return dialogs;
}

function hostFor({
  userId = USER_A,
  email = "person-a@example.test",
  controllerOrigin = CONTROLLER,
  consents,
  dialogs = fakeDialogs(),
  desktopOwnedPaths = [],
} = {}) {
  return {
    session: userId ? { userId, email } : null,
    controllerOrigin,
    consents,
    dialogs,
    desktopOwnedPaths,
  };
}

function createModule(fixture, overrides = {}) {
  return claudeCode.createClaudeCodeDesktopFeatureModule({
    platform: "darwin",
    fs: hermeticFs,
    adminGroupId: null,
    osAccount: () => ({ username: "fixture-user", homedir: fixture.home, shell: fixture.shells.found }),
    lang: () => "en_US.UTF-8",
    etcShellsPath: fixture.etcShells,
    detectTimeoutMs: detection.CLAUDE_CODE_DETECT_TIMEOUT_MS,
    now: () => NOW,
    ...overrides,
  });
}

function setup(overrides = {}) {
  const fixture = makeFixture();
  const consents = memoryConsents();
  // The person's login shell, which a test can change between calls.
  let loginShell = fixture.shells.found;
  const extensions = registry.createDesktopExtensionRegistry([
    createModule(fixture, {
      osAccount: () => ({ username: "fixture-user", homedir: fixture.home, shell: loginShell }),
      ...overrides,
    }),
  ]);
  const invoke = (method, host, payload = {}) =>
    extensions.invoke(claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID, method, payload, host);
  const grantFor = async (instafyUserId, controllerOrigin = CONTROLLER) => {
    const [entry] = await extensions.resolveLaunchGrants({
      projectId: PROJECT_ID,
      controllerOrigin,
      instafyUserId,
      consents,
    });
    return entry.grant;
  };
  const useShell = (name) => {
    loginShell = fixture.shells[name];
  };
  return { fixture, consents, extensions, invoke, grantFor, useShell };
}

// Find, then Use Claude Code on this computer for the first login.
async function consentAs(context, host, login = FIRST_LOGIN) {
  await context.invoke("detect", host);
  return await context.invoke("enable", host, login);
}

function consentStore(context, userId = USER_A) {
  return registry.createDesktopExtensionConsentStore(context.consents, {
    moduleId: claudeCode.CLAUDE_CODE_DESKTOP_FEATURE_MODULE_ID,
    controllerOrigin: CONTROLLER,
    userId,
  });
}

// One login of a record, as Desktop writes it.
function recordLogin(id, configDir = null, consentVersion = consent.CLAUDE_CODE_CONSENT_VERSION) {
  return { id, configDir, consentedAt: NOW.toISOString(), consentVersion };
}

// A consent record as Use Claude Code on this computer writes it, for a test
// whose login shells need not answer: by default, one login in the usual folder.
function writeConsentRecord(context, record) {
  consentStore(context).write({
    osUser: "fixture-user",
    logins: [recordLogin(LOGIN_1)],
    ...record,
  });
}

function readConsentRecord(context, userId = USER_A) {
  return consentStore(context, userId).read();
}

// The dialog that confirms another program or new values while the lane is
// on: 11.13's text, then what it lists (4.2).
const consentDetail = (...listed) => [consent.CLAUDE_CODE_CONSENT_TEXT, ...listed].join("\n\n");
// One login's consent dialog: 11.19's text, then what it lists.
const loginConsentDetail = (...listed) =>
  [consent.CLAUDE_CODE_LOGIN_CONSENT_TEXT, ...listed].join("\n\n");
const loginQuestion = (label, email = "person-a@example.test") =>
  `Use your Claude Code login "${label}" on this computer for ${email}?`;

const grantedLogins = (grant) => JSON.parse(grant.env.INSTAFY_CLAUDE_CODE_LOGINS_JSON);
const grantedShellValues = (grant) => JSON.parse(grant.env.INSTAFY_CLAUDE_CODE_ENV_JSON);

// ---------------------------------------------------------------- detection

test("detection reads the program, PATH and the five D26 values between this run's markers", async () => {
  const fixture = makeFixture();
  process.env.INSTAFY_DETECT_CANARY = "inherited";
  try {
    const found = await detection.detectClaudeCode(shellOptions(fixture, fixture.shells.found));
    assert.equal(found.binaryPath, fixture.claude);
    assert.equal(found.source, "login_shell");
    assert.equal(found.shellAnswered, true);
    // Absolute entries only, in order, without duplicates.
    assert.deepEqual(found.pathEntries, [fixture.binDir, "/usr/bin", "/bin"]);
    assert.deepEqual(found.env, {
      CLAUDE_CONFIG_DIR: path.join(fixture.home, ".claude-work"),
      HTTPS_PROXY: PROXY_WITH_PASSWORD,
      HTTP_PROXY: "http://proxy.corp.example:3128",
      NO_PROXY: "localhost,.corp.example",
      NODE_EXTRA_CA_CERTS: path.join(fixture.home, "corp-ca.pem"),
    });
    assert.equal(JSON.stringify(found).includes("never-printed"), false);
  } finally {
    delete process.env.INSTAFY_DETECT_CANARY;
  }

  // The shell got a minimal environment and the home folder as its cwd.
  const shellEnv = Object.fromEntries(
    fs
      .readFileSync(fixture.envDump, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  assert.equal(shellEnv.HOME, fixture.home);
  assert.equal(shellEnv.USER, "fixture-user");
  assert.equal(shellEnv.SHELL, fixture.shells.found);
  assert.equal(shellEnv.LANG, "en_US.UTF-8");
  assert.equal(shellEnv.INSTAFY_DETECT_CANARY, undefined);
  for (const key of Object.keys(shellEnv)) {
    assert.ok(
      ["HOME", "USER", "SHELL", "LANG", "PWD", "OLDPWD", "SHLVL", "_"].includes(key),
      `the login shell inherited ${key}`,
    );
  }
  assert.equal(fs.readFileSync(fixture.cwdDump, "utf8").trim(), fixture.home);
});

test("an alias or a shell function is not a path, and missing markers count as no answer", async () => {
  const fixture = makeFixture();
  for (const shell of [fixture.shells.alias, fixture.shells.function]) {
    const report = await detection.runClaudeCodeLoginShell(shellOptions(fixture, shell));
    assert.ok(report, "the shell answered");
    assert.equal(report.binaryPath, null);
    assert.deepEqual(report.pathEntries, ["/usr/bin", "/bin"]);
    const result = await detection.detectClaudeCode(shellOptions(fixture, shell));
    assert.equal(result.binaryPath, null);
    assert.equal(result.source, null);
    // It answered, naming no program, so its PATH and values count.
    assert.equal(result.shellAnswered, true);
    assert.deepEqual(result.pathEntries, ["/usr/bin", "/bin"]);
  }

  assert.equal(
    await detection.runClaudeCodeLoginShell(shellOptions(fixture, fixture.shells.noMarkers)),
    null,
  );
  // Then only the usual install locations are looked at.
  const fallback = await detection.detectClaudeCode(
    shellOptions(fixture, fixture.shells.noMarkers, {
      lstat: (file) => {
        if (file === path.join(fixture.home, ".local", "bin", "claude")) {
          return { isFile: () => false, isSymbolicLink: () => true };
        }
        throw Object.assign(new Error("not here"), { code: "ENOENT" });
      },
    }),
  );
  assert.equal(fallback.binaryPath, path.join(fixture.home, ".local", "bin", "claude"));
  assert.equal(fallback.source, "candidate");
  // Its empty PATH and values are not the shell's: it gave no answer.
  assert.equal(fallback.shellAnswered, false);
  assert.deepEqual(fallback.pathEntries, []);
  assert.deepEqual(fallback.env, {});
});

test("a shell /etc/shells does not list is never run", async () => {
  const fixture = makeFixture();
  assert.equal(
    await detection.runClaudeCodeLoginShell(shellOptions(fixture, fixture.shells.unlisted)),
    null,
  );
  assert.equal(
    await detection.runClaudeCodeLoginShell(shellOptions(fixture, "bash")),
    null,
  );
  assert.equal(detection.isListedLoginShell("/bin/zsh", "# comment\n/bin/zsh\n"), true);
  assert.equal(detection.isListedLoginShell("/bin/zsh", "# /bin/zsh\n/bin/bash\n"), false);
});

test("detection stops a shell that runs past its timeout, with its process group", async () => {
  const fixture = makeFixture();
  const started = Date.now();
  // Long enough for the fake shell to start its background job on a busy
  // machine, far shorter than the job itself.
  const report = await detection.runClaudeCodeLoginShell(
    shellOptions(fixture, fixture.shells.slow, { timeoutMs: 2_500 }),
  );
  assert.equal(report, null);
  assert.ok(Date.now() - started < 10_000);
  const sleeper = Number(fs.readFileSync(fixture.sleeperPid, "utf8").trim());
  const deadline = Date.now() + 2_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try {
      process.kill(sleeper, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the shell's background job is stopped too");
});

test("detection refuses output past its cap", async () => {
  const fixture = makeFixture();
  assert.equal(
    await detection.runClaudeCodeLoginShell(
      shellOptions(fixture, fixture.shells.chatty, { outputCapBytes: 64 * 1024 }),
    ),
    null,
  );
});

test("parsing keeps only values between this run's own markers", () => {
  const nonce = "feedfacecafebeef";
  const marker = (name) => `<<instafy-detect-${nonce}-${name}>>`;
  const output = [
    "noise before",
    "<<instafy-detect-0000000000000000-begin>>",
    marker("begin"),
    marker("bin"),
    "/opt/homebrew/bin/claude",
    marker("PATH"),
    "/opt/homebrew/bin:./node_modules/.bin:/usr/bin",
    marker("CLAUDE_CONFIG_DIR"),
    "line one",
    "line two",
    marker("HTTPS_PROXY"),
    marker("end"),
    "noise after",
  ].join("\r\n");
  assert.deepEqual(detection.parseClaudeCodeDetectOutput(output, nonce), {
    binaryPath: "/opt/homebrew/bin/claude",
    pathEntries: ["/opt/homebrew/bin", "/usr/bin"],
    env: {},
  });
  assert.equal(detection.parseClaudeCodeDetectOutput(output, "0000000000000000"), null);
  assert.equal(
    detection.parseClaudeCodeDetectOutput(output.replace(marker("end"), ""), nonce),
    null,
  );
  assert.equal(
    detection.parseClaudeCodeDetectOutput(
      [marker("begin"), marker("bin"), "claude", marker("end")].join("\n"),
      nonce,
    ).binaryPath,
    null,
  );
  const script = detection.buildClaudeCodeDetectScript(nonce);
  assert.match(script, /command -v claude/);
  for (const key of detection.CLAUDE_CODE_LOGIN_SHELL_ENV_KEYS) {
    assert.match(script, new RegExp(`/usr/bin/printenv ${key}`));
  }
  assert.equal(script.includes("printenv;"), false, "no value is printed without its name");
});

// ---------------------------------------------------------------- validation

function validationOptions(overrides = {}) {
  return {
    uid: process.getuid(),
    adminGroupId: null,
    desktopOwnedPaths: [],
    caseInsensitivePaths: process.platform === "darwin",
    ...overrides,
  };
}

test("validation refuses relative, missing, non-executable and writable programs", () => {
  const fixture = makeFixture();
  const check = (file, overrides) =>
    validation.validateClaudeCodeBinary(file, validationOptions(overrides));

  assert.deepEqual(check(fixture.claude), {
    ok: true,
    path: fixture.claude,
    target: fixture.claude,
  });
  assert.equal(check("claude").problem, "relative_path");
  assert.equal(check("bin/claude").problem, "relative_path");
  assert.equal(check(path.join(fixture.binDir, "missing")).problem, "missing");
  assert.equal(check(fixture.binDir).problem, "not_a_file");

  const plain = path.join(fixture.binDir, "plain");
  fs.writeFileSync(plain, "#!/bin/sh\n");
  fs.chmodSync(plain, 0o644);
  assert.equal(check(plain).problem, "not_executable");

  const worldWritable = path.join(fixture.binDir, "world-writable");
  writeExecutable(worldWritable, "#!/bin/sh\n");
  fs.chmodSync(worldWritable, 0o757);
  assert.equal(check(worldWritable).problem, "writable_by_others");

  // Writable by its group: refused, unless that group is the admin group.
  const groupWritable = path.join(fixture.binDir, "group-writable");
  writeExecutable(groupWritable, "#!/bin/sh\n");
  fs.chmodSync(groupWritable, 0o775);
  const gid = fs.statSync(groupWritable).gid;
  assert.equal(check(groupWritable, { adminGroupId: gid + 1 }).problem, "writable_by_others");
  assert.equal(check(groupWritable, { adminGroupId: gid }).ok, true);

  // A folder others can write.
  const openDir = path.join(fixture.root, "open-dir");
  fs.mkdirSync(openDir);
  fs.chmodSync(openDir, 0o777);
  const inOpenDir = path.join(openDir, "claude");
  writeExecutable(inOpenDir, "#!/bin/sh\n");
  assert.equal(check(inOpenDir).problem, "writable_by_others");
});

test("validation refuses programs inside a workspace or project folder, and writable links", () => {
  const fixture = makeFixture();
  const check = (file, overrides) =>
    validation.validateClaudeCodeBinary(file, validationOptions(overrides));

  const projectFolder = path.join(fixture.root, "my-project");
  fs.mkdirSync(path.join(projectFolder, "tools"), { recursive: true });
  const inProject = path.join(projectFolder, "tools", "claude");
  writeExecutable(inProject, "#!/bin/sh\n");
  const inWorkspace = path.join(fixture.workspace, "claude");
  writeExecutable(inWorkspace, "#!/bin/sh\n");
  const owned = { desktopOwnedPaths: [fixture.workspace, projectFolder] };
  assert.equal(check(inWorkspace, owned).problem, "inside_instafy_folder");
  assert.equal(check(inProject, owned).problem, "inside_instafy_folder");
  // A link from outside to a program inside is refused too.
  const linkToProject = path.join(fixture.binDir, "linked-into-project");
  fs.symlinkSync(inProject, linkToProject);
  assert.equal(check(linkToProject, owned).problem, "inside_instafy_folder");

  // A good link keeps its own path; its target is checked.
  const link = path.join(fixture.root, "claude-link");
  fs.symlinkSync(fixture.claude, link);
  assert.deepEqual(check(link), { ok: true, path: link, target: fixture.claude });

  // A link to a target others can write.
  const writableTarget = path.join(fixture.binDir, "writable-target");
  writeExecutable(writableTarget, "#!/bin/sh\n");
  fs.chmodSync(writableTarget, 0o777);
  const linkToWritable = path.join(fixture.root, "link-to-writable");
  fs.symlinkSync(writableTarget, linkToWritable);
  assert.equal(check(linkToWritable).problem, "writable_by_others");

  // A link that sits in a folder others can write.
  const openDir = path.join(fixture.root, "open-links");
  fs.mkdirSync(openDir);
  fs.chmodSync(openDir, 0o777);
  const linkInOpenDir = path.join(openDir, "claude");
  fs.symlinkSync(fixture.claude, linkInOpenDir);
  assert.equal(check(linkInOpenDir).problem, "writable_by_others");
});

// A virtual file system for what a test cannot create: Homebrew's layout,
// owned by the person with the admin group, and a file someone else owns.
function virtualFileSystem(entries) {
  const resolve = (file, depth = 0) => {
    if (depth > 40) {
      throw new Error("loop");
    }
    const parts = file.split("/").filter(Boolean);
    let current = "/";
    for (const part of parts) {
      const next = path.join(current, part);
      const entry = entries[next];
      if (!entry) {
        throw Object.assign(new Error(`ENOENT ${next}`), { code: "ENOENT" });
      }
      current = entry.link ? resolve(path.resolve(current, entry.link), depth + 1) : next;
    }
    return current;
  };
  const stats = (entry) => ({
    uid: entry.uid,
    gid: entry.gid,
    mode: entry.mode,
    isFile: () => entry.type === "file",
    isDirectory: () => entry.type === "dir",
    isSymbolicLink: () => Boolean(entry.link),
  });
  return {
    lstatSync(file) {
      if (file === "/") {
        return stats({ type: "dir", uid: 0, gid: 0, mode: 0o40755 });
      }
      const entry = entries[file];
      if (!entry) {
        throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
      }
      return stats(entry);
    },
    readlinkSync(file) {
      return entries[file].link;
    },
    realpathSync: (file) => resolve(file),
    accessSync(file) {
      if ((entries[resolve(file)].mode & 0o111) === 0) {
        throw new Error("EACCES");
      }
    },
  };
}

test("a target under /opt/homebrew/bin, which only the admin group can also write, passes", () => {
  const person = 501;
  const admin = 80;
  const dir = (uid = person, gid = admin, mode = 0o40775) => ({ type: "dir", uid, gid, mode });
  const files = virtualFileSystem({
    "/opt": dir(0, 0, 0o40755),
    "/opt/homebrew": dir(),
    "/opt/homebrew/bin": dir(),
    "/opt/homebrew/bin/claude": {
      link: "../Caskroom/claude-code/2.1.400/claude",
      uid: person,
      gid: admin,
      mode: 0o120755,
    },
    "/opt/homebrew/Caskroom": dir(),
    "/opt/homebrew/Caskroom/claude-code": dir(),
    "/opt/homebrew/Caskroom/claude-code/2.1.400": dir(),
    "/opt/homebrew/Caskroom/claude-code/2.1.400/claude": {
      type: "file",
      uid: person,
      gid: admin,
      mode: 0o100755,
    },
    "/home": dir(0, 0, 0o40755),
    "/home/other": dir(502, 20, 0o40755),
    "/home/other/claude": { type: "file", uid: 502, gid: 20, mode: 0o100755 },
  });
  const options = {
    uid: person,
    adminGroupId: admin,
    desktopOwnedPaths: [],
    caseInsensitivePaths: true,
    fs: files,
  };
  assert.deepEqual(validation.validateClaudeCodeBinary("/opt/homebrew/bin/claude", options), {
    ok: true,
    path: "/opt/homebrew/bin/claude",
    target: "/opt/homebrew/Caskroom/claude-code/2.1.400/claude",
  });
  assert.equal(
    validation.validateClaudeCodeBinary("/opt/homebrew/bin/claude", {
      ...options,
      adminGroupId: null,
    }).problem,
    "writable_by_others",
  );
  assert.equal(
    validation.validateClaudeCodeBinary("/home/other/claude", options).problem,
    "foreign_owner",
  );
  // Folder names compare ignoring case, as macOS folders do.
  assert.equal(
    validation.validateClaudeCodeBinary("/opt/homebrew/bin/claude", {
      ...options,
      desktopOwnedPaths: ["/OPT/Homebrew"],
    }).problem,
    "inside_instafy_folder",
  );
});

// runtime-agent's rule for a granted CLAUDE_CONFIG_DIR or CA file
// (claude_code/mod.rs, check_private_location), which refuses the whole grant.
test("a login-shell configuration folder or CA file passes only by runtime-agent's rule", () => {
  const person = 501;
  const admin = 80;
  const dir = (uid = person, gid = 20, mode = 0o40700) => ({ type: "dir", uid, gid, mode });
  const file = (uid = person, gid = 20, mode = 0o100644) => ({ type: "file", uid, gid, mode });
  const link = (target, uid = person) => ({ link: target, uid, gid: 20, mode: 0o120755 });
  const files = virtualFileSystem({
    "/Library": dir(0, 0, 0o40755),
    "/Library/corp-ca.pem": file(0, 0),
    "/home": dir(0, 0, 0o40755),
    "/home/person": dir(person, 20, 0o40755),
    "/home/person/.claude-work": dir(),
    "/home/person/corp-ca.pem": file(),
    "/home/person/shared-ca.pem": file(person, 20, 0o100664),
    "/home/person/open-config": dir(person, 20, 0o40777),
    // The admin group may write the program's folder, never these (D26).
    "/home/person/admin-config": dir(person, admin, 0o40775),
    "/home/person/linked-config": link(".claude-work"),
    "/home/person/foreign-link": link(".claude-work", 502),
    "/home/person/loop": link("loop"),
    "/home/person/work": link("/home/person"),
    "/home/person/space": dir(),
    "/home/other": dir(502, 20, 0o40755),
    "/home/other/ca.pem": file(502),
  });
  const options = { uid: person, desktopOwnedPaths: [], caseInsensitivePaths: true, fs: files };
  const usable = (setting, value, overrides = {}) =>
    validation.claudeCodeShellSettingIsUsable(setting, value, { ...options, ...overrides });

  assert.equal(usable("CLAUDE_CONFIG_DIR", "/home/person/.claude-work"), true);
  assert.equal(usable("NODE_EXTRA_CA_CERTS", "/home/person/corp-ca.pem"), true);
  assert.equal(usable("NODE_EXTRA_CA_CERTS", "/Library/corp-ca.pem"), true, "root's own file");
  // A link on the way is followed, the kernel's way, when this user or root owns it.
  assert.equal(usable("CLAUDE_CONFIG_DIR", "/home/person/linked-config"), true);
  assert.equal(usable("CLAUDE_CONFIG_DIR", "/home/person/work/.claude-work"), true);
  assert.equal(usable("NODE_EXTRA_CA_CERTS", "/home/person/work/../person/corp-ca.pem"), true);

  // Each refusal says why, in the program's words; a login's folder is
  // refused with them too (11.19).
  for (const [setting, value, problem] of [
    ["CLAUDE_CONFIG_DIR", "~/.claude-work", "relative_path"],
    ["CLAUDE_CONFIG_DIR", ".claude-work", "relative_path"],
    ["CLAUDE_CONFIG_DIR", "/home/person/.claude-work\n", "relative_path"],
    ["CLAUDE_CONFIG_DIR", "/home/person/missing", "missing"],
    ["CLAUDE_CONFIG_DIR", "/home/person/corp-ca.pem", "not_a_file"],
    ["NODE_EXTRA_CA_CERTS", "/home/person/.claude-work", "not_a_file"],
    ["NODE_EXTRA_CA_CERTS", "/home/person/shared-ca.pem", "writable_by_others"],
    ["CLAUDE_CONFIG_DIR", "/home/person/open-config", "writable_by_others"],
    ["CLAUDE_CONFIG_DIR", "/home/person/admin-config", "writable_by_others"],
    ["CLAUDE_CONFIG_DIR", "/home/person/foreign-link", "foreign_owner"],
    ["CLAUDE_CONFIG_DIR", "/home/person/loop", "too_many_links"],
    ["NODE_EXTRA_CA_CERTS", "/home/other/ca.pem", "foreign_owner"],
  ]) {
    const label = `${setting}=${JSON.stringify(value)}`;
    assert.equal(usable(setting, value), false, label);
    assert.deepEqual(
      validation.checkClaudeCodeShellSetting(setting, value, options),
      { ok: false, problem },
      label,
    );
    if (setting === "CLAUDE_CONFIG_DIR") {
      assert.deepEqual(validation.checkClaudeCodeConfigFolder(value, options), { ok: false, problem }, label);
    }
  }
  // A folder that passes is where its links lead, which is how two logins
  // that name one folder in two ways are told to share it.
  for (const folder of [
    "/home/person/.claude-work",
    "/home/person/linked-config",
    "/home/person/work/.claude-work",
    "/home/person/work/../person/.claude-work/",
  ]) {
    assert.deepEqual(
      validation.checkClaudeCodeConfigFolder(folder, options),
      { ok: true, target: "/home/person/.claude-work" },
      folder,
    );
    assert.equal(validation.claudeCodeFolderRealPath(folder, files), "/home/person/.claude-work", folder);
  }
  // One that is not there is taken as written.
  assert.equal(
    validation.claudeCodeFolderRealPath("/home/person/gone/../gone-too/", files),
    "/home/person/gone-too",
  );

  // Not in a folder Instafy owns, as given or after links; names compare ignoring case.
  assert.equal(
    usable("CLAUDE_CONFIG_DIR", "/home/person/.claude-work", { desktopOwnedPaths: ["/HOME/Person"] }),
    false,
  );
  assert.deepEqual(
    validation.checkClaudeCodeConfigFolder("/home/person/linked-config", {
      ...options,
      desktopOwnedPaths: ["/home/person/.claude-work"],
    }),
    { ok: false, problem: "inside_instafy_folder" },
  );
  assert.equal(
    usable("CLAUDE_CONFIG_DIR", "/home/person/linked-config", {
      desktopOwnedPaths: ["/home/person/.claude-work"],
    }),
    false,
  );
  // As given, a value that passes through an owned folder is inside it.
  assert.equal(usable("NODE_EXTRA_CA_CERTS", "/home/person/space/../corp-ca.pem"), true);
  assert.equal(
    usable("NODE_EXTRA_CA_CERTS", "/home/person/space/../corp-ca.pem", {
      desktopOwnedPaths: ["/home/person/space"],
    }),
    false,
  );

  // Only the two values that name a place are checked, in runtime-agent's order.
  const find = (env) => validation.findUnusableClaudeCodeShellSetting(env, options);
  assert.equal(find({ HTTPS_PROXY: "relative", NO_PROXY: "*" }), null);
  assert.equal(
    find({ CLAUDE_CONFIG_DIR: "/home/person/.claude-work", NODE_EXTRA_CA_CERTS: "/Library/corp-ca.pem" }),
    null,
  );
  assert.equal(
    find({ NODE_EXTRA_CA_CERTS: "/home/other/ca.pem", CLAUDE_CONFIG_DIR: "~/.claude-work" }),
    "CLAUDE_CONFIG_DIR",
  );
  assert.equal(find({ NODE_EXTRA_CA_CERTS: "/home/other/ca.pem" }), "NODE_EXTRA_CA_CERTS");
});

test("the configuration folder and CA file checks hold on a real file system", () => {
  const fixture = makeFixture();
  const options = {
    uid: process.getuid(),
    desktopOwnedPaths: [fixture.workspace],
    caseInsensitivePaths: process.platform === "darwin",
  };
  const usable = (setting, value) =>
    validation.claudeCodeShellSettingIsUsable(setting, value, options);
  assert.equal(usable("CLAUDE_CONFIG_DIR", fixture.configDir), true);
  assert.equal(usable("NODE_EXTRA_CA_CERTS", fixture.caFile), true);
  assert.equal(usable("CLAUDE_CONFIG_DIR", fixture.sharedConfigDir), false);
  const homeLink = path.join(fixture.root, "home-link");
  fs.symlinkSync(fixture.home, homeLink);
  assert.equal(usable("CLAUDE_CONFIG_DIR", path.join(homeLink, ".claude-work")), true);
  fs.chmodSync(fixture.caFile, 0o664);
  assert.equal(usable("NODE_EXTRA_CA_CERTS", fixture.caFile), false);
  fs.chmodSync(fixture.caFile, 0o644);
  const inWorkspace = path.join(fixture.workspace, ".claude");
  fs.mkdirSync(inWorkspace, { mode: 0o700 });
  assert.equal(usable("CLAUDE_CONFIG_DIR", inWorkspace), false);
});

// ------------------------------------------------------------- the module

const NO_LOGINS = [];

// The D26 values the `found` login shell exports.
const FIVE_SHELL_VALUES = (fixture) => ({
  CLAUDE_CONFIG_DIR: fixture.configDir,
  HTTPS_PROXY: PROXY_WITH_PASSWORD,
  HTTP_PROXY: "http://proxy.corp.example:3128",
  NO_PROXY: "localhost,.corp.example",
  NODE_EXTRA_CA_CERTS: fixture.caFile,
});

// What every login shares of them: all but the folder, which is the first login's (11.19).
const FOUR_SHELL_VALUES = (fixture) => {
  const { CLAUDE_CONFIG_DIR: _folder, ...shared } = FIVE_SHELL_VALUES(fixture);
  return shared;
};

// How a dialog lists those four.
const FOUR_SHELL_LINES = (fixture) =>
  `From your login shell:\n${Object.entries(FOUR_SHELL_VALUES(fixture))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}`;

test("off macOS, status reports supported: false and no grant resolves", async () => {
  const context = setup({ platform: "linux" });
  // Even a record left behind grants nothing there.
  writeConsentRecord(context, { binaryPath: context.fixture.claude, pathEntries: [], env: {} });
  const dialogs = fakeDialogs({ folder: context.fixture.secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  for (const [method, payload] of [
    ["status"],
    ["detect"],
    ["locate"],
    ["enable", FIRST_LOGIN],
    ["addLogin", { loginId: LOGIN_2, label: "Personal", folder: "choose" }],
  ]) {
    assert.deepEqual(await context.invoke(method, host, payload), {
      supported: false,
      found: false,
      consented: false,
      logins: NO_LOGINS,
    }, method);
  }
  assert.equal(dialogs.shown.length + dialogs.picks + dialogs.folderPicks.length, 0);
  assert.equal(await context.grantFor(USER_A), null);
});

test("consent is per controller and per user, and grants only the consenting user", async () => {
  const context = setup();
  const dialogs = fakeDialogs();
  const hostA = hostFor({ consents: context.consents, dialogs });
  const { claude, binDir, configDir } = context.fixture;

  assert.deepEqual(await context.invoke("status", hostA), {
    supported: true,
    found: false,
    consented: false,
    logins: NO_LOGINS,
  });
  assert.deepEqual(await context.invoke("detect", hostA), {
    supported: true,
    found: true,
    path: claude,
    consented: false,
    logins: NO_LOGINS,
  });
  // A found path is not a consent.
  assert.equal(await context.grantFor(USER_A), null);
  assert.deepEqual(await context.invoke("enable", hostA, FIRST_LOGIN), {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  });

  const grant = await context.grantFor(USER_A);
  assert.equal(grant.localEngine, "claude-code");
  assert.deepEqual([...consent.CLAUDE_CODE_LAUNCH_GRANT_ENV_KEYS], GRANT_KEYS);
  assert.deepEqual(Object.keys(grant.env).sort(), [...GRANT_KEYS].sort());
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, claude);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_PATH, `${binDir}:/usr/bin:/bin`);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_USER_ID, USER_A);
  // The login shell's CLAUDE_CONFIG_DIR is the login's folder, never a shared value (11.19).
  assert.deepEqual([...consent.CLAUDE_CODE_SHARED_ENV_KEYS], [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
  ]);
  assert.deepEqual(grantedShellValues(grant), FOUR_SHELL_VALUES(context.fixture));
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_LOGINS_JSON, JSON.stringify([{ id: LOGIN_1, configDir }]));

  // Another controller, or another Instafy user, has no consent.
  assert.equal(await context.grantFor(USER_A, OTHER_CONTROLLER), null);
  assert.equal(await context.grantFor(USER_B), null);
  assert.deepEqual(
    await context.invoke("status", hostFor({ consents: context.consents, controllerOrigin: OTHER_CONTROLLER })),
    { supported: true, found: false, consented: false, logins: NO_LOGINS },
  );
  assert.equal(
    (await context.invoke("status", hostFor({ consents: context.consents, userId: USER_B }))).consented,
    false,
  );
  // A start bound to nobody (fixed credentials) is granted nothing.
  assert.equal(await context.grantFor(null), null);

  // Turning it off removes the record, and with it the grant.
  assert.deepEqual(await context.invoke("disable", hostA), {
    supported: true,
    found: true,
    path: claude,
    consented: false,
    logins: NO_LOGINS,
  });
  assert.equal(await context.grantFor(USER_A), null);
  assert.deepEqual(context.consents.read(), {});
});

test("a start bound to the visible session gets its user's grant, in an unpackaged build too", async () => {
  const context = setup();
  await consentAs(context, hostFor({ consents: context.consents }));
  const tokenA = "token-for-a";
  const visibleA = { accessToken: tokenA, userId: USER_A };

  for (const allowAmbientRefresh of [true, false]) {
    const provenance = trust.resolveDesktopControllerStartCredentialProvenance({
      credentialMode: "ambient",
      controllerAccessToken: tokenA,
      visibleSession: visibleA,
      allowAmbientRefresh,
    });
    // Unpackaged builds keep the credential fixed, but the start is still bound.
    assert.equal(provenance.kind, allowAmbientRefresh ? "ambient" : "fixed");
    const boundUser = trust.resolveDesktopControllerStartBoundUserId({
      credentialMode: "ambient",
      controllerAccessToken: tokenA,
      visibleSession: visibleA,
    });
    assert.equal(boundUser, USER_A);
    assert.notEqual(await context.grantFor(boundUser), null);
  }

  // A start that asked for fixed credentials is bound to nobody: no grant.
  const fixedUser = trust.resolveDesktopControllerStartBoundUserId({
    credentialMode: "fixed",
    controllerAccessToken: tokenA,
    visibleSession: visibleA,
  });
  assert.equal(fixedUser, null);
  assert.equal(await context.grantFor(fixedUser), null);

  // A user switch drops the grant, so the start check sees a different grant.
  const grantsA = await context.extensions.resolveLaunchGrants({
    projectId: PROJECT_ID,
    controllerOrigin: CONTROLLER,
    instafyUserId: USER_A,
    consents: context.consents,
  });
  const grantsB = await context.extensions.resolveLaunchGrants({
    projectId: PROJECT_ID,
    controllerOrigin: CONTROLLER,
    instafyUserId: trust.resolveDesktopControllerStartBoundUserId({
      credentialMode: "ambient",
      controllerAccessToken: "token-for-b",
      visibleSession: { accessToken: "token-for-b", userId: USER_B },
    }),
    consents: context.consents,
  });
  assert.equal(grantsB[0].grant, null);
  assert.equal(registry.desktopRuntimeLaunchGrantsEqual(grantsA, grantsB), false);
  // Every start strips every key, the logins' among them, granted or not.
  assert.deepEqual(registry.desktopRuntimeLaunchGrantsForStart(grantsB), [
    { protectedEnvKeys: GRANT_KEYS },
  ]);
});

test("the consent dialog names the host context's account and the folder Desktop read, never anything else in the payload", async () => {
  const context = setup();
  const dialogs = fakeDialogs();
  const hostA = hostFor({ consents: context.consents, dialogs });
  const { claude, configDir } = context.fixture;
  await context.invoke("detect", hostA, { userId: USER_B, instafyUserId: USER_B });
  await context.invoke("enable", hostA, {
    ...FIRST_LOGIN,
    userId: USER_B,
    instafyUserId: USER_B,
    email: "person-b@example.test",
    binaryPath: "/tmp/not-this-one",
    configDir: "/tmp/not-this-folder",
    folder: "/tmp/not-this-folder",
  });

  assert.equal(dialogs.shown.length, 1);
  const [dialog] = dialogs.shown;
  assert.equal(dialog.type, "question");
  assert.equal(dialog.message, 'Use your Claude Code login "Claude Code" on this computer for person-a@example.test?');
  assert.deepEqual(dialog.buttons, ["Use Claude Code", "Cancel"]);
  assert.equal(dialog.cancelId, 1);
  assert.equal(dialog.defaultId, 1);
  assert.equal(
    dialog.detail,
    loginConsentDetail(
      `Program: ${claude}`,
      `Claude Code folder: ${configDir}`,
      [
        "From your login shell:",
        `HTTPS_PROXY=${PROXY_WITH_PASSWORD}`,
        "HTTP_PROXY=http://proxy.corp.example:3128",
        "NO_PROXY=localhost,.corp.example",
        `NODE_EXTRA_CA_CERTS=${context.fixture.caFile}`,
      ].join("\n"),
    ),
  );
  assert.equal(dialog.detail.includes("CLAUDE_CONFIG_DIR"), false);
  assert.equal(dialog.detail.includes(consent.CLAUDE_CODE_OTHER_ACCOUNT_TEXT), false);

  const grant = await context.grantFor(USER_A);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, claude);
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir }]);
  assert.equal(await context.grantFor(USER_B), null);
});

test("the consent texts are the design's, and a login's dialog adds 4.5's note for a second account", async () => {
  assert.equal(
    consent.CLAUDE_CODE_LOGIN_CONSENT_TEXT,
    "Instafy Desktop will start the claude program on this computer, signed in the way you signed in to it yourself in this login's folder, for the turns of your agents whose AI is this login: your messages to them, and the turns they take while you're away, such as their automations and their next steps toward a goal, whenever this computer runs the space. It runs under Anthropic's current terms, and that sign-in may bill your Claude plan or your own API or cloud account. Only your own agents' turns run here, several at a time on each login, each in its own copy of this space's folder whose changes are saved to the folder, never anyone else's. Instafy gives Claude Code the words of each turn: your message, or what Instafy wrote for that turn, such as an automation's prompt. Everyone in the space can read the steps it takes and its replies. Claude Code uses your own Claude Code settings, including what you've allowed it to run without asking, except that it changes files without asking, whatever your own setting says, in this space's folder or its copy and in any other folder your Claude Code settings let it work in, and skips anything else that would need your OK. It can also write to Claude Code's memory for the folder it works in, which your later Claude Code sessions there load, in Instafy or in a terminal. What others wrote in this space's files can steer it within those settings, also in turns nobody watches: it may copy files kept only on this computer, such as .env, into its reply or into files saved to the space, run the space's code through commands or hooks you've allowed, and put their words into that memory, where your later sessions read them. Instafy never reads, stores or sends your Claude sign-in. Only turn this on if the Claude account signed in to this login is yours.",
  );
  // 11.13's text, which also confirms another program while the lane is on.
  assert.equal(
    consent.CLAUDE_CODE_CONSENT_TEXT,
    "Instafy Desktop will start the claude program on this computer, signed in the way you signed in to it yourself, for the turns of your agents whose AI you set to Claude Code: your messages to them, and the turns they take while you're away, such as their automations and their next steps toward a goal, whenever this computer runs the space. It runs under Anthropic's current terms, and that sign-in may bill your Claude plan or your own API or cloud account. Only your own agents' turns run here, several at a time, each in its own copy of this space's folder whose changes are saved to the folder, never anyone else's. Instafy gives Claude Code the words of each turn: your message, or what Instafy wrote for that turn, such as an automation's prompt. Everyone in the space can read the steps it takes and its replies. Claude Code uses your own Claude Code settings, including what you've allowed it to run without asking, except that it changes files without asking, whatever your own setting says, in this space's folder or its copy and in any other folder your Claude Code settings let it work in, and skips anything else that would need your OK. It can also write to Claude Code's memory for the folder it works in, which your later Claude Code sessions there load, in Instafy or in a terminal. What others wrote in this space's files can steer it within those settings, also in turns nobody watches: it may copy files kept only on this computer, such as .env, into its reply or into files saved to the space, run the space's code through commands or hooks you've allowed, and put their words into that memory, where your later sessions read them. Instafy never reads, stores or sends your Claude sign-in. Only turn this on if the Claude account signed in on this computer account is yours.",
  );
  // A login's text is 11.13's with only 11.19's three changes, so every
  // other sentence stays as it is.
  assert.equal(
    consent.CLAUDE_CODE_LOGIN_CONSENT_TEXT.replace(
      "yourself in this login's folder, for the turns of your agents whose AI is this login:",
      "yourself, for the turns of your agents whose AI you set to Claude Code:",
    )
      .replace("several at a time on each login, each", "several at a time, each")
      .replace("signed in to this login is yours.", "signed in on this computer account is yours."),
    consent.CLAUDE_CODE_CONSENT_TEXT,
  );
  assert.equal(consent.CLAUDE_CODE_CONSENT_VERSION, 4);
  assert.equal(
    consent.CLAUDE_CODE_OTHER_ACCOUNT_TEXT,
    "Another Instafy account on this computer account also uses Claude Code. Claude Code turns run on whichever Claude sign-in this computer account has. Only continue if it is yours.",
  );
  for (const text of [consent.CLAUDE_CODE_LOGIN_CONSENT_TEXT, consent.CLAUDE_CODE_CONSENT_TEXT]) {
    for (const banned of ["included", "free", "unlimited"]) {
      assert.equal(text.toLowerCase().includes(banned), false, banned);
    }
  }

  const context = setup();
  await consentAs(context, hostFor({ consents: context.consents, userId: USER_B, email: "b@example.test" }));
  const dialogs = fakeDialogs();
  await consentAs(context, hostFor({ consents: context.consents, dialogs }));
  assert.ok(dialogs.shown[0].detail.includes(`\n\n${consent.CLAUDE_CODE_OTHER_ACCOUNT_TEXT}\n\nProgram: `));
});

test("cancelling the dialog stores nothing; no session, or no email, stores nothing either", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ answer: 1 });
  const hostA = hostFor({ consents: context.consents, dialogs });
  assert.equal((await consentAs(context, hostA)).consented, false);
  assert.deepEqual(context.consents.read(), {});

  const signedOut = hostFor({ consents: context.consents, userId: null });
  assert.deepEqual(await context.invoke("status", signedOut), {
    supported: true,
    found: false,
    consented: false,
    logins: NO_LOGINS,
  });
  await assert.rejects(context.invoke("enable", signedOut, FIRST_LOGIN), /Sign in/);
  await assert.rejects(
    context.invoke("addLogin", signedOut, { loginId: LOGIN_2, label: "Personal", folder: "usual" }),
    /Sign in/,
  );
  await assert.rejects(context.invoke("removeLogin", signedOut, { loginId: LOGIN_1 }), /Sign in/);
  const noController = hostFor({ consents: context.consents, controllerOrigin: null });
  await assert.rejects(context.invoke("detect", noController), /Start a space/);
  for (const [method, payload] of [
    ["enable", FIRST_LOGIN],
    ["addLogin", { loginId: LOGIN_2, label: "Personal", folder: "usual" }],
  ]) {
    await assert.rejects(
      context.invoke(method, hostFor({ consents: context.consents, email: null }), payload),
      /email/,
    );
  }
  assert.deepEqual(context.consents.read(), {});
});

test("extension methods return no secrets, and a login's folder only as that login's", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ pick: context.fixture.otherClaude, folder: context.fixture.secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  const results = [];
  for (const [method, payload] of [
    ["status"],
    ["detect"],
    ["enable", FIRST_LOGIN],
    ["status"],
    ["locate"],
    ["addLogin", { loginId: LOGIN_2, label: "Personal", folder: "choose" }],
    ["removeLogin", { loginId: LOGIN_2 }],
    ["disable"],
  ]) {
    results.push(await context.invoke(method, host, payload));
  }
  const returned = JSON.stringify(results);
  for (const secret of [
    "proxy-password",
    PROXY_WITH_PASSWORD,
    "corp-ca.pem",
    "corp.example",
    "never-printed",
    "INSTAFY_CLAUDE_CODE",
    "CLAUDE_CONFIG_DIR",
  ]) {
    assert.equal(returned.includes(secret), false, `a method returned ${secret}`);
  }
  for (const result of results) {
    assert.deepEqual(
      Object.keys(result).filter((key) => !STATUS_KEYS.includes(key)),
      [],
    );
    for (const login of result.logins) {
      assert.deepEqual(Object.keys(login).filter((key) => !LOGIN_KEYS.includes(key)), []);
    }
    const { logins: _logins, ...rest } = result;
    assert.equal(JSON.stringify(rest).includes(".claude-"), false, "a folder outside logins");
  }
  assert.deepEqual(results[5].logins, [
    { id: LOGIN_1, folder: context.fixture.configDir },
    { id: LOGIN_2, folder: context.fixture.secondConfigDir },
  ]);
});

test("locate stores a picked program only when it validates, and updates a lane that is on", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ pick: null });
  const host = hostFor({ consents: context.consents, dialogs });

  // Cancelled.
  assert.equal((await context.invoke("locate", host)).found, false);
  // Refused: it does not change anything.
  const plain = path.join(context.fixture.root, "not-executable");
  fs.writeFileSync(plain, "x");
  fs.chmodSync(plain, 0o644);
  dialogs.pick = plain;
  assert.deepEqual(await context.invoke("locate", host), {
    supported: true,
    found: false,
    path: plain,
    consented: false,
    problem: "not_executable",
    logins: NO_LOGINS,
  });
  assert.equal((await context.invoke("status", host)).found, false);

  // Not consented: a found program, still not a consent.
  dialogs.pick = context.fixture.otherClaude;
  assert.equal((await context.invoke("locate", host)).path, context.fixture.otherClaude);
  assert.equal(await context.grantFor(USER_A), null);
  await context.invoke("enable", host, FIRST_LOGIN);
  assert.equal(
    (await context.grantFor(USER_A)).env.INSTAFY_CLAUDE_CODE_BIN,
    context.fixture.otherClaude,
  );

  // Consented: a new path changes the grant at once, and keeps the logins.
  dialogs.pick = context.fixture.claude;
  assert.equal((await context.invoke("locate", host)).path, context.fixture.claude);
  const grant = await context.grantFor(USER_A);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, context.fixture.claude);
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir: context.fixture.configDir }]);
});

test("a record from another OS account, of consent version 2 or malformed grants nothing", async () => {
  const context = setup();
  const store = consentStore(context);
  const host = hostFor({ consents: context.consents });
  const { claude, configDir, secondConfigDir } = context.fixture;
  const record = {
    binaryPath: claude,
    pathEntries: ["/usr/bin"],
    env: {},
    osUser: "fixture-user",
    logins: [recordLogin(LOGIN_1, configDir)],
  };
  const grantOf = async (written) => {
    store.write(written);
    return await context.grantFor(USER_A);
  };
  assert.notEqual(await grantOf(record), null);
  const loginIds = Array.from({ length: 11 }, (_, index) =>
    `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  const elevenLogins = loginIds.map((id, index) => recordLogin(id, `/fixture/login-${index}`));
  for (const [why, written] of [
    ["another OS account", { ...record, osUser: "someone-else" }],
    // Version 2's record: one consent for the whole computer, and no login.
    [
      "consent version 2's record",
      {
        binaryPath: claude,
        pathEntries: ["/usr/bin"],
        env: { CLAUDE_CONFIG_DIR: configDir },
        consentedAt: NOW.toISOString(),
        osUser: "fixture-user",
        consentVersion: 2,
      },
    ],
    // Consent for other words is no consent, whoever's record it is; the next test says what is left of this account's own.
    [
      "another OS account's, given consent for other words",
      { ...record, osUser: "someone-else", logins: [recordLogin(LOGIN_1, configDir, 3)] },
    ],
    ["a relative folder of a login given consent for other words", { ...record, logins: [recordLogin(LOGIN_1, ".claude-work", 3)] }],
    ["a login without a version", { ...record, logins: [{ id: LOGIN_1, configDir, consentedAt: NOW.toISOString() }] }],
    ["no login", { ...record, logins: [] }],
    ["logins that are not a list", { ...record, logins: { [LOGIN_1]: recordLogin(LOGIN_1) } }],
    ["a login that is not an object", { ...record, logins: [recordLogin(LOGIN_1), "x"] }],
    ["a login id that is not a UUID", { ...record, logins: [recordLogin("not-a-uuid")] }],
    ["a login id in upper case", { ...record, logins: [recordLogin(LOGIN_1.toUpperCase())] }],
    ["a relative folder", { ...record, logins: [recordLogin(LOGIN_1, ".claude-work")] }],
    ["a folder with a newline", { ...record, logins: [recordLogin(LOGIN_1, `${configDir}\n`)] }],
    ["a folder that is not a string", { ...record, logins: [recordLogin(LOGIN_1, 7)] }],
    ["a login without a time", { ...record, logins: [{ ...recordLogin(LOGIN_1), consentedAt: "never" }] }],
    ["one login twice", { ...record, logins: [recordLogin(LOGIN_1, configDir), recordLogin(LOGIN_1, secondConfigDir)] }],
    ["one folder twice", { ...record, logins: [recordLogin(LOGIN_1, configDir), recordLogin(LOGIN_2, configDir)] }],
    ["the usual folder twice", { ...record, logins: [recordLogin(LOGIN_1), recordLogin(LOGIN_2)] }],
    ["more than ten logins", { ...record, logins: elevenLogins }],
    ["CLAUDE_CONFIG_DIR among the shared values", { ...record, env: { CLAUDE_CONFIG_DIR: configDir } }],
    ["a value no grant carries", { ...record, env: { ANTHROPIC_BASE_URL: "https://x" } }],
    ["a relative PATH entry", { ...record, pathEntries: ["relative"] }],
  ]) {
    assert.equal(await grantOf(written), null, why);
    assert.deepEqual(
      await context.invoke("status", host),
      { supported: true, found: false, consented: false, logins: NO_LOGINS },
      why,
    );
  }
  // A login given consent for other words is left out, and the rest grant.
  const mixed = await grantOf({ ...record, logins: [recordLogin(LOGIN_1, configDir, 2), recordLogin(LOGIN_2)] });
  assert.deepEqual(grantedLogins(mixed), [{ id: LOGIN_2, configDir: null }]);
  // Ten is the most, in the order they were set up.
  const ten = await grantOf({ ...record, logins: elevenLogins.slice(0, 10) });
  assert.deepEqual(
    grantedLogins(ten).map((login) => login.id),
    loginIds.slice(0, 10),
  );
});

// docs/Local-Engine-Turns.md 4.2: new consent words, and Turn off, end the
// consent. The program the person confirmed here is still a find, so they
// needn't look for it, or locate one that is an alias, again.
test("a record whose logins agreed to other words grants nothing, but its program is still found and each login keeps its folder", async () => {
  // A program the person located, not the one their login shell names, and
  // two logins, from the Desktop before the words changed.
  const agreedBefore = (fixture, logins) => ({
    binaryPath: fixture.otherClaude,
    pathEntries: ["/usr/bin"],
    env: {},
    osUser: "fixture-user",
    logins,
  });
  const context = setup();
  const dialogs = fakeDialogs({ answer: 1 });
  const host = hostFor({ consents: context.consents, dialogs });
  const { otherClaude, binDir, secondConfigDir } = context.fixture;
  const written = agreedBefore(context.fixture, [recordLogin(LOGIN_1, secondConfigDir, 3), recordLogin(LOGIN_2, null, 3)]);
  consentStore(context).write(written);
  const found = { supported: true, found: true, path: otherClaude, consented: false, logins: NO_LOGINS };
  assert.deepEqual(await context.invoke("status", host), found);
  assert.equal(await context.grantFor(USER_A), null);

  // The dialog has the new words, the same program and that login's own
  // folder; the login shell's values are read now, as for Locate.
  assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), found);
  assert.equal(dialogs.shown[0].message, loginQuestion("Claude Code"));
  assert.equal(
    dialogs.shown[0].detail,
    loginConsentDetail(`Program: ${otherClaude}`, `Claude Code folder: ${secondConfigDir}`, FOUR_SHELL_LINES(context.fixture)),
  );
  // Cancelled: the record still grants nothing, and is as it was.
  assert.deepEqual(readConsentRecord(context), written);
  assert.equal(await context.grantFor(USER_A), null);

  dialogs.answer = 0;
  assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), {
    ...found,
    consented: true,
    logins: [{ id: LOGIN_1, folder: secondConfigDir }],
  });
  // Only the login the person was asked about now.
  assert.deepEqual(readConsentRecord(context), {
    binaryPath: otherClaude,
    pathEntries: [binDir, "/usr/bin", "/bin"],
    env: FOUR_SHELL_VALUES(context.fixture),
    osUser: "fixture-user",
    logins: [recordLogin(LOGIN_1, secondConfigDir)],
  });

  // Which folder the dialog names for a login of such a record: the usual one
  // for a login that had it, though the login shell names another; and the
  // login shell's for one the record has not, or whose folder others can change.
  const folderAskedFor = async (login, logins, prepare = () => {}) => {
    const other = setup();
    consentStore(other).write(agreedBefore(other.fixture, logins(other.fixture)));
    prepare(other.fixture);
    const asked = fakeDialogs({ answer: 1 });
    await other.invoke("enable", hostFor({ consents: other.consents, dialogs: asked }), { loginId: login, label: "Any" });
    const line = asked.shown[0].detail.split("\n\n").find((part) => part.startsWith("Claude Code folder: "));
    return line === `Claude Code folder: ${other.fixture.configDir}` ? "the login shell's" : line;
  };
  const usual = "Claude Code folder: Claude Code's usual folder";
  assert.equal(await folderAskedFor(LOGIN_2, () => [recordLogin(LOGIN_2, null, 3)]), usual);
  assert.equal(await folderAskedFor(LOGIN_3, () => [recordLogin(LOGIN_2, null, 3)]), "the login shell's");
  assert.equal(
    await folderAskedFor(
      LOGIN_1,
      (fixture) => [recordLogin(LOGIN_1, fixture.secondConfigDir, 3)],
      (fixture) => fs.chmodSync(fixture.secondConfigDir, 0o770),
    ),
    "the login shell's",
  );
});

test("Turn off, and removing the last login, keep the program as found and the login's folder for this Desktop session, and nothing of the consent", async () => {
  for (const [method, payload] of [
    ["disable", undefined],
    ["removeLogin", { loginId: LOGIN_1 }],
  ]) {
    // Desktop started after the person set it up: no Find or Locate in this session.
    const context = setup();
    const dialogs = fakeDialogs();
    const host = hostFor({ consents: context.consents, dialogs });
    const { otherClaude, configDir, secondConfigDir } = context.fixture;
    writeConsentRecord(context, {
      binaryPath: otherClaude,
      pathEntries: ["/usr/bin"],
      env: {},
      logins: [recordLogin(LOGIN_1, secondConfigDir)],
    });
    const off = { supported: true, found: true, path: otherClaude, consented: false, logins: NO_LOGINS };
    assert.deepEqual(await context.invoke(method, host, payload), off, method);
    assert.deepEqual(await context.invoke("status", host), off, method);
    assert.deepEqual(context.consents.read(), {}, method);
    assert.equal(await context.grantFor(USER_A), null, method);
    // Nobody else's account learns of it.
    assert.equal((await context.invoke("status", hostFor({ consents: context.consents, userId: USER_B }))).found, false, method);

    // Turned on again it is as it was: the same program, and the folder that
    // login had, though the login shell names another.
    assert.equal((await context.invoke("enable", host, FIRST_LOGIN)).consented, true, method);
    assert.equal(
      dialogs.shown[0].detail,
      loginConsentDetail(`Program: ${otherClaude}`, `Claude Code folder: ${secondConfigDir}`, FOUR_SHELL_LINES(context.fixture)),
      method,
    );
    assert.equal(dialogs.picks, 0, method);
    assert.equal((await context.grantFor(USER_A)).env.INSTAFY_CLAUDE_CODE_BIN, otherClaude, method);

    // Find after Turn off reads the login shell again, for a person who
    // changed where it keeps Claude Code: its folder is the first login's.
    await context.invoke(method, host, payload);
    context.useShell("foundOther");
    await context.invoke("detect", host);
    await context.invoke("enable", host, FIRST_LOGIN);
    assert.match(dialogs.shown[1].detail, new RegExp(`Claude Code folder: ${configDir}\\n`), method);

    // A Desktop started after Turn off knows nothing of it.
    await context.invoke(method, host, payload);
    const restarted = registry.createDesktopExtensionRegistry([createModule(context.fixture)]);
    assert.deepEqual(
      await restarted.invoke(claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID, "status", {}, host),
      { supported: true, found: false, consented: false, logins: NO_LOGINS },
      method,
    );
  }
});

test("a program confirmed before is not located again when claude is an alias, and gives way to what Find or Locate turns up", async () => {
  const context = setup();
  context.useShell("aliasValues");
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, otherClaude, configDir, caFile } = context.fixture;
  writeConsentRecord(context, { binaryPath: claude, pathEntries: ["/usr/bin"], env: {} });
  // Find while it is on turns up no program for an alias; Turn off then
  // still knows the one in use, and Find again changes nothing about that.
  await context.invoke("detect", host);
  const off = { supported: true, found: true, path: claude, consented: false, logins: NO_LOGINS };
  assert.deepEqual(await context.invoke("disable", host), off);
  assert.deepEqual(await context.invoke("detect", host), off);
  assert.equal((await context.invoke("enable", host, FIRST_LOGIN)).consented, true);
  assert.equal(dialogs.picks, 0);
  const grant = await context.grantFor(USER_A);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, claude);
  assert.deepEqual(grantedShellValues(grant), { NODE_EXTRA_CA_CERTS: caFile });
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir }]);

  // A login-shell value Desktop can't use is named for it as for any find.
  await context.invoke("disable", host);
  context.useShell("aliasSharedConfig");
  assert.deepEqual(await context.invoke("detect", host), {
    ...off,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "CLAUDE_CONFIG_DIR",
  });

  // What Find or Locate turns up takes its place.
  context.useShell("foundOther");
  assert.deepEqual(await context.invoke("detect", host), { ...off, path: otherClaude });
  const located = setup();
  const picks = fakeDialogs({ pick: located.fixture.otherClaude });
  const locatedHost = hostFor({ consents: located.consents, dialogs: picks });
  writeConsentRecord(located, { binaryPath: located.fixture.claude, pathEntries: ["/usr/bin"], env: {} });
  await located.invoke("disable", locatedHost);
  assert.equal((await located.invoke("locate", locatedHost)).path, located.fixture.otherClaude);
  assert.equal((await located.invoke("status", locatedHost)).path, located.fixture.otherClaude);
});

test("a program confirmed before that Desktop would refuse now is not found any more", async () => {
  const context = setup();
  const host = hostFor({ consents: context.consents });
  const { otherClaude, otherBinDir } = context.fixture;
  writeConsentRecord(context, { binaryPath: otherClaude, pathEntries: ["/usr/bin"], env: {} });
  assert.equal((await context.invoke("disable", host)).path, otherClaude);
  // Nothing is said about it: Find, or the person, looks for one that is there.
  const none = { supported: true, found: false, consented: false, logins: NO_LOGINS };
  fs.chmodSync(otherBinDir, 0o777);
  assert.deepEqual(await context.invoke("status", host), none);
  fs.chmodSync(otherBinDir, 0o755);
  fs.rmSync(otherClaude);
  assert.deepEqual(await context.invoke("status", host), none);
  await assert.rejects(context.invoke("enable", host, FIRST_LOGIN), /Find the claude program on this computer first\./);
  assert.deepEqual(context.consents.read(), {});
});

test("a login-shell configuration folder or CA file Desktop can't use is named, and never consented to", async () => {
  for (const [shell, setting] of [
    ["relativeConfig", "CLAUDE_CONFIG_DIR"],
    ["sharedConfig", "CLAUDE_CONFIG_DIR"],
    ["missingCa", "NODE_EXTRA_CA_CERTS"],
  ]) {
    const context = setup();
    context.useShell(shell);
    const dialogs = fakeDialogs();
    const host = hostFor({ consents: context.consents, dialogs });
    const refused = {
      supported: true,
      found: false,
      path: context.fixture.claude,
      consented: false,
      problem: "shell_setting_unusable",
      shellSetting: setting,
      logins: NO_LOGINS,
    };
    assert.deepEqual(await context.invoke("detect", host), refused, shell);
    assert.deepEqual(await context.invoke("status", host), refused, shell);
    // runtime-agent would refuse every turn on that login, or every turn
    // at all, so nobody is asked. The login shell's CLAUDE_CONFIG_DIR is the
    // first login's folder.
    assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), refused, shell);
    assert.equal(dialogs.shown.length, 0, shell);
    assert.deepEqual(context.consents.read(), {}, shell);
    assert.equal(await context.grantFor(USER_A), null, shell);
  }

  // Locate takes the login shell's values too, and is held to the same rule.
  const context = setup();
  context.useShell("sharedConfig");
  const dialogs = fakeDialogs({ pick: context.fixture.otherClaude });
  assert.deepEqual(await context.invoke("locate", hostFor({ consents: context.consents, dialogs })), {
    supported: true,
    found: false,
    path: context.fixture.otherClaude,
    consented: false,
    problem: "shell_setting_unusable",
    shellSetting: "CLAUDE_CONFIG_DIR",
    logins: NO_LOGINS,
  });
});

test("a CA file that changes after consent shows as the program's problem, and a login's folder as that login's", async () => {
  const context = setup();
  const host = hostFor({ consents: context.consents });
  const { claude, caFile, configDir } = context.fixture;
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  assert.deepEqual(await consentAs(context, host), on);
  const grant = await context.grantFor(USER_A);

  fs.rmSync(caFile);
  assert.deepEqual(await context.invoke("status", host), {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  });
  // The grant stays what the person consented to; runtime-agent checks it again before each turn.
  assert.deepEqual(await context.grantFor(USER_A), grant);
  fs.writeFileSync(caFile, "fixture CA bundle\n");
  fs.chmodSync(caFile, 0o644);
  assert.deepEqual(await context.invoke("status", host), on);

  // A login's folder that others can change, or that is gone, makes that
  // login not ready, and the program is still found.
  fs.chmodSync(configDir, 0o770);
  assert.deepEqual(await context.invoke("status", host), {
    ...on,
    logins: [{ id: LOGIN_1, folder: configDir, problem: "writable_by_others" }],
  });
  assert.deepEqual(await context.grantFor(USER_A), grant);
  fs.chmodSync(configDir, 0o700);
  fs.renameSync(configDir, `${configDir}-moved`);
  assert.deepEqual(await context.invoke("status", host), {
    ...on,
    logins: [{ id: LOGIN_1, folder: configDir, problem: "missing" }],
  });
  fs.renameSync(`${configDir}-moved`, configDir);
  assert.deepEqual(await context.invoke("status", host), on);
});

test("while the lane is on, Find and a refused Locate answer the path in use, with what they found beside it", async () => {
  const context = setup();
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, otherClaude, configDir, caFile } = context.fixture;
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  assert.deepEqual(await consentAs(context, host), on);
  const binaryInUse = async () => (await context.grantFor(USER_A)).env.INSTAFY_CLAUDE_CODE_BIN;

  // Find turns up another program: turns keep the one in use, so the answer does too.
  context.useShell("foundOther");
  assert.deepEqual(await context.invoke("detect", host), { ...on, candidatePath: otherClaude });
  assert.deepEqual(await context.invoke("status", host), { ...on, candidatePath: otherClaude });
  assert.equal(await binaryInUse(), claude);

  // Find turns up nothing: the program in use still works.
  context.useShell("alias");
  assert.deepEqual(await context.invoke("detect", host), { ...on, candidateProblem: "not_found" });
  assert.deepEqual(await context.invoke("status", host), { ...on, candidateProblem: "not_found" });

  // A pick Desktop can't use changes nothing, and shows only in its own answer.
  const plain = path.join(context.fixture.root, "not-executable");
  fs.writeFileSync(plain, "x");
  fs.chmodSync(plain, 0o644);
  dialogs.pick = plain;
  assert.deepEqual(await context.invoke("locate", host), {
    ...on,
    candidatePath: plain,
    candidateProblem: "not_executable",
  });
  assert.deepEqual(await context.invoke("status", host), { ...on, candidateProblem: "not_found" });
  assert.equal(await binaryInUse(), claude);

  // Another program whose login-shell values Desktop can't use: named, and not consented to.
  context.useShell("otherMissingCa");
  const unusable = {
    ...on,
    candidatePath: otherClaude,
    candidateProblem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };
  assert.deepEqual(await context.invoke("detect", host), unusable);
  const asked = dialogs.shown.length;
  assert.deepEqual(await context.invoke("enable", host), unusable);
  assert.equal(dialogs.shown.length, asked);
  assert.equal(await binaryInUse(), claude);

  // While the lane is on, the login shell's CLAUDE_CONFIG_DIR is no login's
  // folder, so one Desktop can't use keeps nothing from being offered.
  context.useShell("otherSharedConfig");
  assert.deepEqual(await context.invoke("detect", host), { ...on, candidatePath: otherClaude });

  // Use Claude Code on this computer confirms what Find turned up, through
  // 11.13's dialog, for every login, and changes no login.
  context.useShell("foundOther");
  assert.deepEqual(await context.invoke("detect", host), { ...on, candidatePath: otherClaude });
  assert.deepEqual(await context.invoke("enable", host), { ...on, path: otherClaude });
  const confirmed = dialogs.shown[dialogs.shown.length - 1];
  assert.equal(confirmed.message, "Use Claude Code on this computer for person-a@example.test?");
  assert.equal(
    confirmed.detail,
    consentDetail(`Program: ${otherClaude}`, `From your login shell:\nNODE_EXTRA_CA_CERTS=${caFile}`),
  );
  assert.equal(await binaryInUse(), otherClaude);
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)), [{ id: LOGIN_1, configDir }]);
});

test("while the lane is on, Find offers the program in use again with login-shell values that replace recorded ones Desktop can't use", async () => {
  const context = setup();
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, otherClaude, caFile, configDir } = context.fixture;
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  assert.deepEqual(await consentAs(context, host), on);
  const grantedEnv = async () => grantedShellValues(await context.grantFor(USER_A));

  // The CA file goes after consent. A Find whose shell still names it reads nothing new.
  fs.rmSync(caFile);
  const stale = {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };
  assert.deepEqual(await context.invoke("detect", host), stale);
  // New values Desktop can't use either are not offered, and nobody is asked about them.
  context.useShell("missingCa");
  assert.deepEqual(await context.invoke("detect", host), stale);
  const asked = dialogs.shown.length;
  assert.deepEqual(await context.invoke("enable", host), stale);
  assert.equal(dialogs.shown.length, asked);

  // The person stops exporting it and chooses Find: the program in use shows
  // beside itself, and turns keep the recorded values until Use Claude Code
  // on this computer confirms the new ones.
  context.useShell("configOnly");
  const renewed = { ...stale, candidatePath: claude };
  assert.deepEqual(await context.invoke("detect", host), renewed);
  assert.deepEqual(await context.invoke("status", host), renewed);
  assert.equal((await grantedEnv()).NODE_EXTRA_CA_CERTS, caFile);
  // The shell's CLAUDE_CONFIG_DIR plays no part: a folder Desktop can't use offers the same.
  context.useShell("sharedConfig");
  assert.deepEqual(await context.invoke("detect", host), renewed);

  // Locating the program in use keeps that find, and drops a find of another program.
  dialogs.pick = claude;
  assert.deepEqual(await context.invoke("locate", host), renewed);
  context.useShell("foundOther");
  assert.deepEqual(await context.invoke("detect", host), {
    ...stale,
    candidatePath: otherClaude,
    candidateProblem: "shell_setting_unusable",
  });
  assert.deepEqual(await context.invoke("locate", host), stale);
  assert.equal((await grantedEnv()).NODE_EXTRA_CA_CERTS, caFile);

  // Use Claude Code on this computer confirms the new values through the
  // dialog, which lists no CLAUDE_CONFIG_DIR, and the login keeps its folder.
  context.useShell("configOnly");
  assert.deepEqual(await context.invoke("detect", host), renewed);
  assert.deepEqual(await context.invoke("enable", host), on);
  assert.equal(dialogs.shown.length, asked + 1);
  assert.equal(dialogs.shown[asked].detail, consentDetail(`Program: ${claude}`));
  assert.deepEqual(await grantedEnv(), {});
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)), [{ id: LOGIN_1, configDir }]);
  assert.deepEqual(await context.invoke("status", host), on);

  // Once the recorded values pass, a Find of the same program with other
  // values offers nothing, and Use Claude Code on this computer confirms the record as it is.
  fs.writeFileSync(caFile, "fixture CA bundle\n");
  fs.chmodSync(caFile, 0o644);
  context.useShell("found");
  assert.deepEqual(await context.invoke("detect", host), on);
  assert.deepEqual(await context.invoke("status", host), on);
  assert.deepEqual(await context.invoke("enable", host), on);
  assert.equal(dialogs.shown.length, asked + 2);
  assert.equal(dialogs.shown[asked + 1].detail, consentDetail(`Program: ${claude}`));
  assert.deepEqual(await grantedEnv(), {});
});

test("while the lane is on, a Find whose login shell gave no answer offers no new values, and Use Claude Code on this computer keeps the recorded ones", async () => {
  // Short, so the shell that hangs runs out quickly. No shell here has to
  // answer: the record is written as Use Claude Code on this computer writes it.
  const context = setup({ detectTimeoutMs: 1_000 });
  const { fixture } = context;
  // Where the native installer puts claude, the first place Find looks when
  // the login shell gives no answer.
  const localBin = path.join(fixture.home, ".local", "bin");
  fs.mkdirSync(localBin, { recursive: true });
  fs.chmodSync(path.join(fixture.home, ".local"), 0o755);
  fs.chmodSync(localBin, 0o755);
  const localClaude = path.join(localBin, "claude");
  writeExecutable(localClaude, "#!/bin/sh\nexit 0\n");
  writeConsentRecord(context, {
    binaryPath: localClaude,
    pathEntries: [localBin, "/usr/bin", "/bin"],
    env: { NODE_EXTRA_CA_CERTS: fixture.caFile },
    logins: [recordLogin(LOGIN_1, fixture.configDir)],
  });
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const on = {
    supported: true,
    found: true,
    path: localClaude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: fixture.configDir }],
  };
  const grant = await context.grantFor(USER_A);

  // Such a Find turns up the program in use with no PATH and no values. It
  // shows nothing beside it, and confirming again asks about the recorded
  // values, never the empty ones.
  context.useShell("noMarkers");
  assert.deepEqual(await context.invoke("detect", host), on);
  assert.deepEqual(await context.invoke("enable", host), on);
  assert.equal(dialogs.shown.length, 1);
  assert.equal(
    dialogs.shown[0].detail,
    consentDetail(`Program: ${localClaude}`, `From your login shell:\nNODE_EXTRA_CA_CERTS=${fixture.caFile}`),
  );
  assert.deepEqual(await context.grantFor(USER_A), grant);

  // The CA file goes. That Find read nothing, so it offers nothing in its place.
  fs.rmSync(fixture.caFile);
  const stale = {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };
  assert.deepEqual(await context.invoke("status", host), stale);
  // Nor does a Find whose shell prints no markers, runs past its time limit,
  // prints past the output cap or is not in /etc/shells, and Use for my
  // messages asks about none of them.
  for (const shell of ["noMarkers", "slow", "chatty", "unlisted"]) {
    context.useShell(shell);
    assert.deepEqual(await context.invoke("detect", host), stale, shell);
    assert.deepEqual(await context.invoke("enable", host), stale, shell);
  }
  assert.equal(dialogs.shown.length, 1);
  assert.deepEqual(await context.grantFor(USER_A), grant);
});

test("while the lane is on, a Find whose login shell names no program, as for an alias, offers its new values for the program in use", async () => {
  const context = setup();
  const { claude, configDir, caFile } = context.fixture;
  const dialogs = fakeDialogs({ pick: claude });
  const host = hostFor({ consents: context.consents, dialogs });
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  const grantedEnv = async () => grantedShellValues(await context.grantFor(USER_A));

  // Find can't follow an alias, so the person located the program. Locate
  // read the login shell, and Use Claude Code on this computer recorded its
  // values, its CLAUDE_CONFIG_DIR as the first login's folder.
  context.useShell("aliasValues");
  assert.deepEqual(await context.invoke("locate", host), { ...on, consented: false, logins: NO_LOGINS });
  assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), on);
  assert.equal((await context.grantFor(USER_A)).env.INSTAFY_CLAUDE_CODE_PATH, "/usr/bin:/bin");
  assert.deepEqual(await grantedEnv(), { NODE_EXTRA_CA_CERTS: caFile });
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)), [{ id: LOGIN_1, configDir }]);

  // The CA file goes. A Find whose shell still names it, names another
  // Desktop can't use either, or gives no answer, found no other program and
  // offers nothing, and Use Claude Code on this computer asks about none of them.
  fs.rmSync(caFile);
  const stale = {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };
  for (const shell of ["aliasValues", "aliasMissingCa", "noMarkers"]) {
    context.useShell(shell);
    const nothingNew = { ...stale, candidateProblem: "not_found" };
    assert.deepEqual(await context.invoke("detect", host), nothingNew, shell);
    assert.deepEqual(await context.invoke("enable", host), nothingNew, shell);
  }
  assert.equal(dialogs.shown.length, 1);
  // Locating the program in use drops the last of those finds, which read nothing.
  assert.deepEqual(await context.invoke("locate", host), stale);

  // The person stops exporting it and chooses Find. Still no program, but
  // values that pass with the one in use, which shows beside itself. The
  // shell's CLAUDE_CONFIG_DIR is no login's folder, so one Desktop can't use
  // offers the same.
  const renewed = { ...stale, candidatePath: claude };
  context.useShell("aliasSharedConfig");
  assert.deepEqual(await context.invoke("detect", host), renewed);
  context.useShell("aliasConfigOnly");
  assert.deepEqual(await context.invoke("detect", host), renewed);
  assert.deepEqual(await context.invoke("status", host), renewed);
  // Locating the program in use keeps that find, and turns keep the recorded values.
  assert.deepEqual(await context.invoke("locate", host), renewed);
  assert.equal((await grantedEnv()).NODE_EXTRA_CA_CERTS, caFile);

  // Use Claude Code on this computer confirms the program in use with that
  // Find's PATH and values, through the consent dialog, which lists the
  // program and the values as for any consent; the PATH entries go only into
  // the record. The find stays, and with the recorded values passing it
  // shows only that it found no other program.
  const confirmed = { ...on, candidateProblem: "not_found" };
  const listed = consentDetail(`Program: ${claude}`);
  assert.deepEqual(await context.invoke("enable", host), confirmed);
  assert.equal(dialogs.shown.length, 2);
  assert.equal(dialogs.shown[1].detail, listed);
  const grant = await context.grantFor(USER_A);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, claude);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_PATH, "/opt/corp-tools/bin:/usr/bin:/bin");
  assert.deepEqual(await grantedEnv(), {});
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir }]);
  assert.deepEqual(await context.invoke("status", host), confirmed);

  // While the recorded values pass, a Find of no program with other values
  // that pass offers nothing, and Use Claude Code on this computer confirms the record as it is.
  fs.writeFileSync(caFile, "fixture CA bundle\n");
  fs.chmodSync(caFile, 0o644);
  context.useShell("aliasValues");
  assert.deepEqual(await context.invoke("detect", host), confirmed);
  assert.deepEqual(await context.invoke("enable", host), confirmed);
  assert.equal(dialogs.shown.length, 3);
  assert.equal(dialogs.shown[2].detail, listed);
  assert.deepEqual(await context.grantFor(USER_A), grant);
});

test("while the lane is on, a Find whose login shell names no program shows a copy it turns up in a usual folder, not new values for the program in use", async () => {
  const context = setup();
  const { fixture } = context;
  const { claude, configDir, caFile } = fixture;
  const dialogs = fakeDialogs({ pick: claude });
  const host = hostFor({ consents: context.consents, dialogs });
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  // Find can't follow the login shell's alias, so the person located the
  // program, and Use Claude Code on this computer recorded the values Locate read. Then
  // the CA file goes.
  context.useShell("aliasValues");
  await context.invoke("locate", host);
  assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), on);
  const grant = await context.grantFor(USER_A);
  fs.rmSync(caFile);
  const stale = {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };

  // The shell's alias names no program, so Find looks in the usual folders,
  // where an earlier install left a link whose target is gone. Find shows
  // that copy with its problem, though the shell's new values pass with the
  // program in use, and Use Claude Code on this computer asks nothing.
  const localBin = path.join(fixture.home, ".local", "bin");
  fs.mkdirSync(localBin, { recursive: true });
  fs.chmodSync(path.join(fixture.home, ".local"), 0o755);
  fs.chmodSync(localBin, 0o755);
  const localClaude = path.join(localBin, "claude");
  fs.symlinkSync(path.join(fixture.home, ".local", "share", "claude", "versions", "1.0.0"), localClaude);
  context.useShell("aliasConfigOnly");
  const gone = { ...stale, candidatePath: localClaude, candidateProblem: "missing" };
  assert.deepEqual(await context.invoke("detect", host), gone);
  assert.deepEqual(await context.invoke("enable", host), gone);
  assert.equal(dialogs.shown.length, 1);
  assert.deepEqual(await context.grantFor(USER_A), grant);

  // A copy there that Desktop can use shows as another program with the new
  // values, and Use Claude Code on this computer switches to it.
  fs.rmSync(localClaude);
  writeExecutable(localClaude, "#!/bin/sh\nexit 0\n");
  assert.deepEqual(await context.invoke("detect", host), { ...stale, candidatePath: localClaude });
  assert.deepEqual(await context.invoke("enable", host), { ...on, path: localClaude });
  assert.equal(dialogs.shown.length, 2);
  assert.equal(dialogs.shown[1].detail, consentDetail(`Program: ${localClaude}`));
  const switched = await context.grantFor(USER_A);
  assert.equal(switched.env.INSTAFY_CLAUDE_CODE_BIN, localClaude);
  assert.equal(switched.env.INSTAFY_CLAUDE_CODE_PATH, "/opt/corp-tools/bin:/usr/bin:/bin");
  assert.deepEqual(grantedShellValues(switched), {});
  assert.deepEqual(grantedLogins(switched), [{ id: LOGIN_1, configDir }]);
});

test("Locate without a Find reads the login shell, so the grant carries its PATH, D26 values and folder", async () => {
  const context = setup();
  const { fixture } = context;
  const dialogs = fakeDialogs({ pick: fixture.otherClaude });
  const host = hostFor({ consents: context.consents, dialogs });

  assert.equal(fs.existsSync(fixture.envDump), false);
  assert.deepEqual(await context.invoke("locate", host), {
    supported: true,
    found: true,
    path: fixture.otherClaude,
    consented: false,
    logins: NO_LOGINS,
  });
  assert.equal(fs.existsSync(fixture.envDump), true, "the login shell ran, as for Find");
  assert.equal((await context.invoke("enable", host, FIRST_LOGIN)).consented, true);
  assert.equal(
    dialogs.shown[0].detail,
    loginConsentDetail(
      `Program: ${fixture.otherClaude}`,
      `Claude Code folder: ${fixture.configDir}`,
      FOUR_SHELL_LINES(fixture),
    ),
  );
  const grant = await context.grantFor(USER_A);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_BIN, fixture.otherClaude);
  // The picked program, with the shell's PATH.
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_PATH, `${fixture.binDir}:/usr/bin:/bin`);
  assert.deepEqual(grantedShellValues(grant), FOUR_SHELL_VALUES(fixture));
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir: fixture.configDir }]);

  // What the shell said stays for the next Locate, which does not run it again.
  fs.rmSync(fixture.envDump);
  await context.invoke("disable", host);
  dialogs.pick = fixture.claude;
  assert.equal((await context.invoke("locate", host)).path, fixture.claude);
  assert.equal(fs.existsSync(fixture.envDump), false);
  await context.invoke("enable", host, FIRST_LOGIN);
  assert.deepEqual(grantedShellValues(await context.grantFor(USER_A)), FOUR_SHELL_VALUES(fixture));

  // A login shell that gives no answer leaves them empty, as it does for
  // Find, and names no folder, so the first login is in the usual one.
  const quiet = setup();
  quiet.useShell("noMarkers");
  const quietDialogs = fakeDialogs({ pick: quiet.fixture.claude });
  const quietHost = hostFor({ consents: quiet.consents, dialogs: quietDialogs });
  assert.equal((await quiet.invoke("locate", quietHost)).found, true);
  await quiet.invoke("enable", quietHost, FIRST_LOGIN);
  assert.equal(
    quietDialogs.shown[0].detail,
    loginConsentDetail(`Program: ${quiet.fixture.claude}`, "Claude Code folder: Claude Code's usual folder"),
  );
  const quietGrant = await quiet.grantFor(USER_A);
  assert.equal(quietGrant.env.INSTAFY_CLAUDE_CODE_PATH, "");
  assert.equal(quietGrant.env.INSTAFY_CLAUDE_CODE_ENV_JSON, "{}");
  assert.equal(quietGrant.env.INSTAFY_CLAUDE_CODE_LOGINS_JSON, JSON.stringify([{ id: LOGIN_1, configDir: null }]));
});

// ------------------------------------------------------------ logins (11.19)

// What Desktop says of a name it won't show in its consent dialog.
const LABEL_REFUSAL =
  "A Claude Code login's name must be 1 to 60 characters on one line, with no double quotes or invisible characters. Rename the login, then try again.";

test("Use Claude Code on this computer sets up the first login in the login shell's CLAUDE_CONFIG_DIR, or the usual folder, and records it alone", async () => {
  const context = setup();
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, binDir, configDir } = context.fixture;
  // Its id in either case, kept as the controller writes it.
  await consentAs(context, host, { loginId: LOGIN_1.toUpperCase(), label: "Work" });
  assert.equal(dialogs.shown[0].message, loginQuestion("Work"));
  // The program and the shared values, and the one login with its folder and its own consent.
  assert.deepEqual(readConsentRecord(context), {
    binaryPath: claude,
    pathEntries: [binDir, "/usr/bin", "/bin"],
    env: FOUR_SHELL_VALUES(context.fixture),
    osUser: "fixture-user",
    logins: [{ id: LOGIN_1, configDir, consentedAt: NOW.toISOString(), consentVersion: 4 }],
  });

  // A login shell that sets no CLAUDE_CONFIG_DIR: the usual folder, which
  // the dialog names as such, and the grant as null.
  const usual = setup();
  usual.useShell("plain");
  const usualDialogs = fakeDialogs();
  const usualHost = hostFor({ consents: usual.consents, dialogs: usualDialogs });
  assert.deepEqual(await consentAs(usual, usualHost), {
    supported: true,
    found: true,
    path: usual.fixture.claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: null }],
  });
  assert.equal(
    usualDialogs.shown[0].detail,
    loginConsentDetail(`Program: ${usual.fixture.claude}`, "Claude Code folder: Claude Code's usual folder"),
  );
  const grant = await usual.grantFor(USER_A);
  assert.deepEqual(grantedLogins(grant), [{ id: LOGIN_1, configDir: null }]);
  assert.equal(grant.env.INSTAFY_CLAUDE_CODE_ENV_JSON, "{}");

  // Without a Find there is nothing to confirm.
  const unfound = setup();
  await assert.rejects(
    unfound.invoke("enable", hostFor({ consents: unfound.consents }), FIRST_LOGIN),
    /Find the claude program on this computer first\./,
  );
});

test("while the lane is on, Use Claude Code on this computer confirms the program for every login and never adds one", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ folder: context.fixture.secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, otherClaude, configDir, secondConfigDir } = context.fixture;
  await consentAs(context, host);
  await context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" });
  const logins = [
    { id: LOGIN_1, folder: configDir },
    { id: LOGIN_2, folder: secondConfigDir },
  ];
  const on = { supported: true, found: true, path: claude, consented: true, logins };

  // Naming a login does not add it this way, and a payload that names none
  // is not refused: while the lane is on, enable reads no payload.
  context.useShell("foundOther");
  await context.invoke("detect", host);
  assert.deepEqual(
    await context.invoke("enable", host, { loginId: LOGIN_3, label: "Team" }),
    { ...on, path: otherClaude },
  );
  assert.equal(dialogs.shown[dialogs.shown.length - 1].message, "Use Claude Code on this computer for person-a@example.test?");
  assert.deepEqual(await context.invoke("enable", host, { loginId: "not a login" }), { ...on, path: otherClaude });
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)), [
    { id: LOGIN_1, configDir },
    { id: LOGIN_2, configDir: secondConfigDir },
  ]);
  // Each login keeps the consent it was given.
  assert.deepEqual(
    readConsentRecord(context).logins.map((login) => login.consentVersion),
    [4, 4],
  );
});

test("a login id must be a UUID and a name a trimmed line of 1 to 60 characters; anything else is refused, and nothing asked or written", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ folder: context.fixture.secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  await context.invoke("detect", host);
  const badIds = [
    undefined,
    null,
    42,
    "",
    "not-a-uuid",
    `{${LOGIN_1}}`,
    ` ${LOGIN_1}`,
    `${LOGIN_1}\n`,
    LOGIN_1.replace(/-/g, ""),
    `${LOGIN_1.slice(0, -1)}g`,
    // Full-width digits and letters look like hex but are not.
    LOGIN_1.replace(/c/g, "\u{ff43}"),
  ];
  const badLabels = [
    undefined,
    null,
    7,
    ["Work"],
    "",
    " ",
    " Work",
    "Work ",
    "Wo\nrk",
    "Wo\trk",
    "Wo\u0000rk",
    "Wo\u007frk",
    "Wo\u0085rk",
    "Wo\u{2028}rk",
    "Wo\u{2029}rk",
    "Wo\ud800rk",
    "x".repeat(61),
    "\u{1F4BC}".repeat(61),
  ];
  for (const loginId of badIds) {
    await assert.rejects(
      context.invoke("enable", host, { loginId, label: "Work" }),
      (error) => {
        assert.equal(error.message, "Instafy couldn't tell which Claude Code login this is. Reload the page, then try again.");
        return true;
      },
      String(loginId),
    );
  }
  for (const payload of [undefined, null, "x", [LOGIN_1], { label: "Work" }]) {
    await assert.rejects(context.invoke("enable", host, payload), /which Claude Code login/);
  }
  for (const label of badLabels) {
    await assert.rejects(
      context.invoke("enable", host, { loginId: LOGIN_1, label }),
      (error) => {
        assert.equal(error.message, LABEL_REFUSAL);
        return true;
      },
      JSON.stringify(label),
    );
  }
  assert.equal(dialogs.shown.length, 0);
  assert.deepEqual(context.consents.read(), {});

  // The longest name, counted in characters rather than UTF-16 units, passes, quoted as given.
  const longest = "\u{1F4BC}".repeat(60);
  assert.equal(consent.parseClaudeCodeLoginLabel(longest), longest);
  assert.equal(consent.parseClaudeCodeLoginLabel("Kim's work & co."), "Kim's work & co.");
  // The dialog quotes the name, so a double quote in it is refused.
  assert.equal(consent.parseClaudeCodeLoginLabel('Work "A" & co.'), null);
  await context.invoke("enable", host, { loginId: LOGIN_1, label: longest });
  assert.equal(dialogs.shown[0].message, loginQuestion(longest));

  // Add a login and Remove from this computer hold the same rules, and Add a
  // login's folder is one of two words, never a path.
  const before = context.consents.read();
  for (const loginId of badIds) {
    await assert.rejects(
      context.invoke("addLogin", host, { loginId, label: "Personal", folder: "usual" }),
      /which Claude Code login/,
    );
    await assert.rejects(context.invoke("removeLogin", host, { loginId }), /which Claude Code login/);
  }
  for (const label of badLabels) {
    await assert.rejects(
      context.invoke("addLogin", host, { loginId: LOGIN_2, label, folder: "usual" }),
      (error) => error.message === LABEL_REFUSAL,
    );
  }
  for (const folder of [
    undefined,
    null,
    "",
    "Usual",
    "chosen",
    context.fixture.secondConfigDir,
    { path: context.fixture.secondConfigDir },
  ]) {
    await assert.rejects(
      context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder }),
      (error) => {
        assert.equal(error.message, "Choose Claude Code's usual folder or another folder for this login.");
        return true;
      },
      JSON.stringify(folder),
    );
  }
  assert.equal(dialogs.shown.length, 1);
  assert.equal(dialogs.folderPicks.length, 0);
  assert.deepEqual(context.consents.read(), before);
});

test("a login's name holds no format character but the joiners, and no double quote, so the dialog's question reads as it is", async () => {
  // The reviewer's name: a right-to-left override, then words it turns
  // around into `Personal" for you@corp.example?`, so the question would
  // seem to name that account, with the real one reversed after it.
  const reversed = '\u{202e}?elpmaxe.proc@uoy rof "lanosreP';
  // Each kind of format character (Unicode category Cf).
  const formatCharacters = {
    "embeddings and overrides": [0x202a, 0x202b, 0x202c, 0x202d, 0x202e],
    isolates: [0x2066, 0x2067, 0x2068, 0x2069],
    "direction marks": [0x200e, 0x200f, 0x61c],
    "zero-width characters": [0x200b, 0x2060, 0xfeff],
    "other format characters": [0xad, 0x600, 0x6dd, 0x180e, 0x2061, 0x206a, 0xfff9, 0x110bd, 0x1d173, 0xe0001, 0xe0067],
  };
  for (const [kind, codes] of Object.entries(formatCharacters)) {
    for (const code of codes) {
      assert.equal(
        consent.parseClaudeCodeLoginLabel(`Wo${String.fromCodePoint(code)}rk`),
        null,
        `${kind}: U+${code.toString(16)}`,
      );
    }
  }
  // Every format character there is, but the two joiners.
  let formatCount = 0;
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) {
      continue;
    }
    const character = String.fromCodePoint(code);
    if (!/\p{Cf}/u.test(character)) {
      continue;
    }
    formatCount += 1;
    const passes = consent.parseClaudeCodeLoginLabel(`Wo${character}rk`) !== null;
    assert.equal(passes, code === 0x200c || code === 0x200d, `U+${code.toString(16)}`);
  }
  assert.ok(formatCount > 150, `${formatCount} format characters`);
  for (const label of [
    reversed,
    "\u{202e}?elpmaxe.proc@uoy rof lanosreP",
    'Personal" for you@corp.example? Not "x',
    '"Work"',
    "\u{2066}Work\u{2069}",
  ]) {
    assert.equal(consent.parseClaudeCodeLoginLabel(label), null, JSON.stringify(label));
  }
  // Names some people need pass, as given: an emoji sequence joined by ZWJ,
  // a word parted by ZWNJ, a variation selector, a combining mark and a
  // typographic apostrophe.
  const kept = [
    "\u{1f469}\u{200d}\u{1f4bb} Dev",
    "\u{645}\u{6cc}\u{200c}\u{62e}\u{648}\u{627}\u{647}\u{645}",
    "\u{2764}\u{fe0f} Home",
    "Cafe\u{301}",
    "Kim\u{2019}s work",
  ];
  for (const label of kept) {
    assert.equal(consent.parseClaudeCodeLoginLabel(label), label, JSON.stringify(label));
  }

  // Through the methods: refused with a plain sentence, before any picker or dialog.
  const context = setup();
  const dialogs = fakeDialogs({ folder: context.fixture.secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  await context.invoke("detect", host);
  for (const label of [reversed, "Wo\u{200b}rk", 'Work "A"']) {
    await assert.rejects(
      context.invoke("enable", host, { loginId: LOGIN_1, label }),
      (error) => {
        assert.equal(error.message, LABEL_REFUSAL);
        return true;
      },
      JSON.stringify(label),
    );
  }
  assert.deepEqual(context.consents.read(), {});
  await context.invoke("enable", host, { loginId: LOGIN_1, label: kept[0] });
  for (const label of [reversed, "Wo\u{2066}rk"]) {
    await assert.rejects(
      context.invoke("addLogin", host, { loginId: LOGIN_2, label, folder: "choose" }),
      (error) => {
        assert.equal(error.message, LABEL_REFUSAL);
        return true;
      },
      JSON.stringify(label),
    );
  }
  assert.equal(dialogs.folderPicks.length, 0);
  assert.deepEqual(dialogs.shown.map((dialog) => dialog.message), [loginQuestion(kept[0])]);
});

test("an email with an invisible format character names no account, so no consent dialog is shown for it", async () => {
  const context = setup();
  const dialogs = fakeDialogs({ folder: context.fixture.secondConfigDir });
  await consentAs(context, hostFor({ consents: context.consents, dialogs }));
  const emailRefusal = "Instafy couldn't read this account's email. Sign in again, then try again.";
  for (const email of [
    // The reviewer's trick on the email itself: an address reversed after an override.
    "\u{202e}tset.elpmaxe@a-nosrep",
    "person-a@example.test\u{200e}",
    "person\u{200b}-a@example.test",
    "person-a@exa\u{feff}mple.test",
    "\u{2066}person-a@example.test\u{2069}",
  ]) {
    const host = hostFor({ consents: context.consents, dialogs, email });
    // The account is still the session's, so what Desktop has for it reads as before.
    assert.equal((await context.invoke("status", host)).consented, true, JSON.stringify(email));
    for (const [method, payload] of [
      ["enable", undefined],
      ["addLogin", { loginId: LOGIN_2, label: "Personal", folder: "choose" }],
    ]) {
      await assert.rejects(
        context.invoke(method, host, payload),
        (error) => {
          assert.equal(error.message, emailRefusal);
          return true;
        },
        `${method} ${JSON.stringify(email)}`,
      );
    }
  }
  assert.equal(dialogs.shown.length, 1, "only the first login's dialog");
  assert.equal(dialogs.folderPicks.length, 0);

  // An account with no record gets no first login's dialog either.
  const fresh = setup();
  const freshDialogs = fakeDialogs();
  const freshHost = hostFor({
    consents: fresh.consents,
    dialogs: freshDialogs,
    email: "\u{202e}tset.elpmaxe@a-nosrep",
  });
  await fresh.invoke("detect", freshHost);
  await assert.rejects(fresh.invoke("enable", freshHost, FIRST_LOGIN), (error) => error.message === emailRefusal);
  assert.equal(freshDialogs.shown.length, 0);
  assert.deepEqual(fresh.consents.read(), {});
});

test("Add a login needs the lane on, opens a native folder picker for another folder, and adds the login once its own dialog is confirmed", async () => {
  const context = setup();
  const { claude, configDir, secondConfigDir, home } = context.fixture;
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const personal = { loginId: LOGIN_2, label: "Personal" };
  await context.invoke("detect", host);
  await assert.rejects(
    context.invoke("addLogin", host, { ...personal, folder: "usual" }),
    (error) => {
      assert.equal(error.message, "Turn on Claude Code on this computer first.");
      return true;
    },
  );
  assert.equal(dialogs.shown.length + dialogs.folderPicks.length, 0);
  const first = { id: LOGIN_1, folder: configDir };
  const on = { supported: true, found: true, path: claude, consented: true, logins: [first] };
  assert.deepEqual(await context.invoke("enable", host, FIRST_LOGIN), on);
  const grantBefore = await context.grantFor(USER_A);

  // Another folder: the native picker, then the login's dialog. Cancelling
  // either changes nothing.
  assert.deepEqual(await context.invoke("addLogin", host, { ...personal, folder: "choose" }), on);
  assert.deepEqual(dialogs.folderPicks, [
    { title: PICK_FOLDER_TEXT, message: PICK_FOLDER_TEXT, buttonLabel: "Use This Folder", defaultPath: home },
  ]);
  assert.equal(dialogs.shown.length, 1);
  dialogs.folder = secondConfigDir;
  dialogs.answer = 1;
  assert.deepEqual(await context.invoke("addLogin", host, { ...personal, folder: "choose" }), on);
  assert.equal(dialogs.shown.length, 2);
  assert.deepEqual(await context.grantFor(USER_A), grantBefore);

  dialogs.answer = 0;
  const second = { id: LOGIN_2, folder: secondConfigDir };
  assert.deepEqual(
    await context.invoke("addLogin", host, { ...personal, folder: "choose" }),
    { ...on, logins: [first, second] },
  );
  const dialog = dialogs.shown[2];
  assert.equal(dialog.message, loginQuestion("Personal"));
  assert.equal(
    dialog.detail,
    loginConsentDetail(`Program: ${claude}`, `Claude Code folder: ${secondConfigDir}`, FOUR_SHELL_LINES(context.fixture)),
  );
  assert.deepEqual(dialog.buttons, ["Use Claude Code", "Cancel"]);
  assert.equal(dialog.defaultId, 1);
  assert.equal(dialog.cancelId, 1);
  // The grant carries both, in order; the program and shared values stay.
  const grant = await context.grantFor(USER_A);
  assert.deepEqual(grantedLogins(grant), [
    { id: LOGIN_1, configDir },
    { id: LOGIN_2, configDir: secondConfigDir },
  ]);
  for (const key of ["INSTAFY_CLAUDE_CODE_BIN", "INSTAFY_CLAUDE_CODE_PATH", "INSTAFY_CLAUDE_CODE_ENV_JSON"]) {
    assert.equal(grant.env[key], grantBefore.env[key], key);
  }
  assert.deepEqual(readConsentRecord(context).logins[1], {
    id: LOGIN_2,
    configDir: secondConfigDir,
    consentedAt: NOW.toISOString(),
    consentVersion: 4,
  });

  // The usual folder needs no picker.
  assert.deepEqual(
    await context.invoke("addLogin", host, { loginId: LOGIN_3, label: "Team", folder: "usual" }),
    { ...on, logins: [first, second, { id: LOGIN_3, folder: null }] },
  );
  assert.equal(dialogs.folderPicks.length, 3);
  assert.equal(
    dialogs.shown[3].detail,
    loginConsentDetail(`Program: ${claude}`, "Claude Code folder: Claude Code's usual folder", FOUR_SHELL_LINES(context.fixture)),
  );
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)).map((login) => login.configDir), [
    configDir,
    secondConfigDir,
    null,
  ]);
});

test("Add a login refuses a login already set up here, and a folder another login uses, by where it really is, the usual folder once", async () => {
  const context = setup();
  // The first login is in the usual folder.
  context.useShell("plain");
  const { home, root, configDir } = context.fixture;
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  await consentAs(context, host);
  let before = context.consents.read();
  const refused = async (payload, sentence) => {
    await assert.rejects(context.invoke("addLogin", host, payload), (error) => {
      assert.equal(error.message, sentence);
      return true;
    });
    assert.deepEqual(context.consents.read(), before);
  };
  const usedFolder =
    "Another of your Claude Code logins on this computer already uses this folder. Choose another one.";

  // The same login, in another folder or by its id in upper case.
  dialogs.folder = configDir;
  for (const loginId of [LOGIN_1, LOGIN_1.toUpperCase()]) {
    await refused({ loginId, label: "Claude Code", folder: "choose" }, "This login is already set up on this computer.");
  }
  // The usual folder again, by name, by its path or through a link to it.
  await refused(
    { loginId: LOGIN_2, label: "Personal", folder: "usual" },
    "Another of your Claude Code logins on this computer already uses Claude Code's usual folder.",
  );
  const usualFolder = path.join(home, ".claude");
  fs.mkdirSync(usualFolder, { mode: 0o700 });
  const linkToUsual = path.join(home, "claude-link");
  fs.symlinkSync(usualFolder, linkToUsual);
  for (const folder of [usualFolder, linkToUsual]) {
    dialogs.folder = folder;
    await refused({ loginId: LOGIN_2, label: "Personal", folder: "choose" }, usedFolder);
  }
  assert.equal(dialogs.shown.length, 1, "only the first login's dialog");

  // Another folder is set up; then it is taken too, however it is named.
  dialogs.folder = configDir;
  assert.deepEqual(
    (await context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" })).logins,
    [
      { id: LOGIN_1, folder: null },
      { id: LOGIN_2, folder: configDir },
    ],
  );
  before = context.consents.read();
  const linkToWork = path.join(root, "work-link");
  fs.symlinkSync(configDir, linkToWork);
  for (const folder of [configDir, linkToWork, `${configDir}/`, `${configDir}/../.claude-work`]) {
    dialogs.folder = folder;
    await refused({ loginId: LOGIN_3, label: "Team", folder: "choose" }, usedFolder);
  }

  // A login whose folder is the usual one by its path counts as the usual
  // folder too: the usual folder is ~/.claude, in the account's home folder.
  const byPath = setup();
  const byPathUsual = path.join(byPath.fixture.home, ".claude");
  fs.mkdirSync(byPathUsual, { mode: 0o700 });
  writeConsentRecord(byPath, {
    binaryPath: byPath.fixture.claude,
    pathEntries: [byPath.fixture.binDir],
    env: {},
    logins: [recordLogin(LOGIN_1, byPathUsual)],
  });
  await assert.rejects(
    byPath.invoke("addLogin", hostFor({ consents: byPath.consents }), {
      loginId: LOGIN_2,
      label: "Personal",
      folder: "usual",
    }),
    /already uses Claude Code's usual folder/,
  );
});

test("Add a login takes at most ten logins on this computer", async () => {
  const context = setup();
  const { home, claude, binDir } = context.fixture;
  const ids = Array.from({ length: 11 }, (_, index) =>
    `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  const folders = ids.map((_, index) => {
    const folder = path.join(home, `.claude-${index}`);
    fs.mkdirSync(folder, { mode: 0o700 });
    return folder;
  });
  writeConsentRecord(context, {
    binaryPath: claude,
    pathEntries: [binDir],
    env: {},
    logins: ids.slice(0, 10).map((id, index) => recordLogin(id, folders[index])),
  });
  const dialogs = fakeDialogs({ folder: folders[10] });
  const host = hostFor({ consents: context.consents, dialogs });
  const eleventh = { loginId: ids[10], label: "Eleventh", folder: "choose" };
  await assert.rejects(
    context.invoke("addLogin", host, eleventh),
    (error) => {
      assert.equal(
        error.message,
        "This computer already has 10 of your Claude Code logins. Remove one from this computer, then try again.",
      );
      return true;
    },
  );
  assert.equal(dialogs.folderPicks.length + dialogs.shown.length, 0);

  // Removing one makes room.
  await context.invoke("removeLogin", host, { loginId: ids[0] });
  const added = await context.invoke("addLogin", host, eleventh);
  assert.deepEqual(added.logins.map((login) => login.id), ids.slice(1));
  assert.equal(grantedLogins(await context.grantFor(USER_A)).length, 10);
});

test("Add a login checks a chosen folder as CLAUDE_CONFIG_DIR is checked, and says why it won't use it", async () => {
  const context = setup();
  const { claude, configDir, sharedConfigDir, home, workspace, caFile } = context.fixture;
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs, desktopOwnedPaths: [workspace] });
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  };
  assert.deepEqual(await consentAs(context, host), on);
  const before = context.consents.read();
  const inWorkspace = path.join(workspace, ".claude");
  fs.mkdirSync(inWorkspace, { mode: 0o700 });
  const choose = "Choose the Claude Code folder you signed in to.";
  const refusals = [
    [
      sharedConfigDir,
      "Other accounts on this computer can change this folder, so Instafy Desktop won't use it. Choose a folder only you can change.",
    ],
    [caFile, `This isn't a folder. ${choose}`],
    [path.join(home, ".claude-gone"), `Instafy Desktop can't find this folder. ${choose}`],
    [inWorkspace, `This folder is inside a folder Instafy uses, so Instafy Desktop won't use it. ${choose}`],
    ["relative/folder", `Instafy Desktop can't use this folder. ${choose}`],
  ];
  for (const [folder, sentence] of refusals) {
    dialogs.folder = folder;
    await assert.rejects(
      context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" }),
      (error) => {
        assert.equal(error.message, sentence);
        return true;
      },
      folder,
    );
  }
  assert.equal(dialogs.folderPicks.length, refusals.length);
  assert.equal(dialogs.shown.length, 1, "only the first login's dialog");
  assert.deepEqual(context.consents.read(), before);

  // A program or shared value that would make every turn refuse: nobody is
  // asked about a login, not even for its folder, and the answer says why.
  fs.rmSync(caFile);
  assert.deepEqual(
    await context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" }),
    { ...on, found: false, problem: "shell_setting_unusable", shellSetting: "NODE_EXTRA_CA_CERTS" },
  );
  assert.equal(dialogs.folderPicks.length, refusals.length);
  assert.deepEqual(context.consents.read(), before);
});

test("Remove from this computer removes one login, and removing the last turns the lane off", async () => {
  const context = setup();
  const { claude, configDir, secondConfigDir } = context.fixture;
  const dialogs = fakeDialogs({ folder: secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  await consentAs(context, host);
  await context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" });
  const on = { supported: true, found: true, path: claude, consented: true };
  const both = [
    { id: LOGIN_1, folder: configDir },
    { id: LOGIN_2, folder: secondConfigDir },
  ];
  const before = context.consents.read();

  // A login not set up here changes nothing.
  assert.deepEqual(await context.invoke("removeLogin", host, { loginId: LOGIN_3 }), { ...on, logins: both });
  assert.deepEqual(context.consents.read(), before);

  assert.deepEqual(
    await context.invoke("removeLogin", host, { loginId: LOGIN_1 }),
    { ...on, logins: [both[1]] },
  );
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)), [{ id: LOGIN_2, configDir: secondConfigDir }]);
  assert.equal(dialogs.shown.length, 2, "removing asks nothing");

  // The last one: the record goes, and with it the grant.
  assert.deepEqual(
    await context.invoke("removeLogin", host, { loginId: LOGIN_2.toUpperCase() }),
    { ...on, consented: false, logins: NO_LOGINS },
  );
  assert.deepEqual(context.consents.read(), {});
  assert.equal(await context.grantFor(USER_A), null);
  // With nothing set up, removing is no error.
  assert.equal((await context.invoke("removeLogin", host, { loginId: LOGIN_2 })).consented, false);
});

test("no method looks inside a login's folder or Claude Code's usual folder, only at each folder and the links to it", async () => {
  const touched = [];
  const watchedFs = Object.fromEntries(
    Object.entries(hermeticFs).map(([name, call]) => [
      name,
      (file, ...rest) => {
        touched.push([name, file]);
        return call(file, ...rest);
      },
    ]),
  );
  const context = setup({ fs: watchedFs });
  const { home, configDir, secondConfigDir, root } = context.fixture;
  const usualFolder = path.join(home, ".claude");
  fs.mkdirSync(usualFolder, { mode: 0o700 });
  const linkToSecond = path.join(root, "personal-link");
  fs.symlinkSync(secondConfigDir, linkToSecond);
  const dialogs = fakeDialogs({ folder: linkToSecond });
  const host = hostFor({ consents: context.consents, dialogs });
  await consentAs(context, host);
  await context.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" });
  await context.invoke("addLogin", host, { loginId: LOGIN_3, label: "Team", folder: "usual" });
  dialogs.folder = configDir;
  await assert.rejects(
    context.invoke("addLogin", host, { loginId: "c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4", label: "Again", folder: "choose" }),
    /already uses this folder/,
  );
  await context.invoke("status", host);
  await context.invoke("removeLogin", host, { loginId: LOGIN_2 });
  await context.invoke("disable", host);

  const inside = (file, folder) => typeof file === "string" && file.startsWith(`${folder}/`);
  for (const [name, file] of touched) {
    for (const folder of [configDir, secondConfigDir, usualFolder]) {
      assert.equal(inside(file, folder), false, `${name}(${file})`);
    }
  }
  // It did look at each folder itself.
  for (const folder of [configDir, secondConfigDir, usualFolder]) {
    assert.ok(touched.some(([, file]) => file === folder), folder);
  }
});

// ------------------------------------------------------ restarts (4.3, 4.4)

function runtimeHarness(context) {
  const replaced = [];
  const state = {
    runtime: {
      handle: "runtime-1",
      projectId: PROJECT_ID,
      controllerOrigin: CONTROLLER,
      instafyUserId: USER_A,
      launchGrants: context.extensions.launchGrantsWithoutValues(),
    },
    decision: "replaced",
    // Answers for the next replacements, in order, before `decision`.
    decisions: [],
  };
  const invoke = (methodId, host, payload = {}) =>
    registry.invokeDesktopExtensionWithLaunchGrants({
      registry: context.extensions,
      extensionId: claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID,
      methodId,
      payload,
      host,
      withRuntimeLock: async (operation) => await operation(),
      runningRuntime: () => state.runtime,
      replaceRuntime: async (current) => {
        replaced.push(current.handle);
        const decision = state.decisions.length > 0 ? state.decisions.shift() : state.decision;
        if (decision === "kept") {
          return "kept";
        }
        const launchGrants = await context.extensions.resolveLaunchGrants({
          projectId: current.projectId,
          controllerOrigin: current.controllerOrigin,
          instafyUserId: current.instafyUserId,
          consents: context.consents,
        });
        state.runtime = { ...current, handle: `runtime-${replaced.length + 1}`, launchGrants };
        return "replaced";
      },
    });
  return { replaced, state, invoke };
}

test("after enable, disable or locate, the runtime is replaced only when its grant changes", async () => {
  const context = setup();
  const harness = runtimeHarness(context);
  const dialogs = fakeDialogs({ pick: context.fixture.otherClaude });
  const hostA = hostFor({ consents: context.consents, dialogs });
  const hostB = hostFor({ consents: context.consents, dialogs, userId: USER_B, email: "b@example.test" });

  await harness.invoke("detect", hostA);
  await harness.invoke("status", hostA);
  assert.deepEqual(harness.replaced, []);

  await harness.invoke("enable", hostA, FIRST_LOGIN);
  assert.deepEqual(harness.replaced, ["runtime-1"]);
  assert.notEqual(harness.state.runtime.launchGrants[0].grant, null);

  // Confirming the same program again leaves the grant as it was.
  await harness.invoke("enable", hostA);
  assert.equal(harness.replaced.length, 1);

  // Another Instafy user's change restarts nothing.
  await harness.invoke("detect", hostB);
  await harness.invoke("enable", hostB, FIRST_LOGIN);
  await harness.invoke("disable", hostB);
  assert.equal(harness.replaced.length, 1);

  // A new path for the runtime's user does.
  await harness.invoke("locate", hostA);
  assert.equal(harness.replaced.length, 2);
  assert.equal(
    harness.state.runtime.launchGrants[0].grant.env.INSTAFY_CLAUDE_CODE_BIN,
    context.fixture.otherClaude,
  );
  await harness.invoke("locate", hostA);
  assert.equal(harness.replaced.length, 2);

  await harness.invoke("disable", hostA);
  assert.equal(harness.replaced.length, 3);
  assert.equal(harness.state.runtime.launchGrants[0].grant, null);

  // A runtime whose start was not bound to the visible session is never
  // granted, so a consent change cannot alter it.
  harness.state.runtime = { ...harness.state.runtime, instafyUserId: null };
  await harness.invoke("detect", hostA);
  assert.equal((await harness.invoke("enable", hostA, FIRST_LOGIN)).consented, true);
  assert.equal(harness.replaced.length, 3);
});

test("Add a login and Remove from this computer change the grant, so they replace the runtime as enable and disable do", async () => {
  const context = setup();
  const harness = runtimeHarness(context);
  const { configDir, secondConfigDir } = context.fixture;
  const dialogs = fakeDialogs({ folder: secondConfigDir });
  const host = hostFor({ consents: context.consents, dialogs });
  const runtimeLogins = () => grantedLogins(harness.state.runtime.launchGrants[0].grant);
  const extensionId = claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID;
  for (const method of ["addLogin", "removeLogin"]) {
    assert.equal(context.extensions.methodIsReadOnly(extensionId, method), false, method);
  }

  await harness.invoke("detect", host);
  await harness.invoke("enable", host, FIRST_LOGIN);
  assert.deepEqual(harness.replaced, ["runtime-1"]);
  await harness.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" });
  assert.equal(harness.replaced.length, 2);
  assert.deepEqual(runtimeLogins(), [
    { id: LOGIN_1, configDir },
    { id: LOGIN_2, configDir: secondConfigDir },
  ]);

  // A refusal, a cancelled dialog or an id not set up here changes nothing, so nothing is replaced.
  await assert.rejects(
    harness.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "usual" }),
    /already set up/,
  );
  dialogs.answer = 1;
  await harness.invoke("addLogin", host, { loginId: LOGIN_3, label: "Team", folder: "usual" });
  dialogs.answer = 0;
  await harness.invoke("removeLogin", host, { loginId: LOGIN_3 });
  assert.equal(harness.replaced.length, 2);

  // Keep working puts the record back, for either change.
  harness.state.decision = "kept";
  const before = context.consents.read();
  for (const [method, payload] of [
    ["removeLogin", { loginId: LOGIN_2 }],
    ["addLogin", { loginId: LOGIN_3, label: "Team", folder: "usual" }],
  ]) {
    await assert.rejects(harness.invoke(method, host, payload), (error) => {
      assert.equal(error.code, "desktop_extension_change_not_made");
      return true;
    }, method);
    assert.deepEqual(context.consents.read(), before, method);
  }
  assert.equal(harness.replaced.length, 4);
  assert.equal((await context.invoke("status", host)).logins.length, 2);

  harness.state.decision = "replaced";
  await harness.invoke("removeLogin", host, { loginId: LOGIN_2 });
  assert.equal(harness.replaced.length, 5);
  assert.deepEqual(runtimeLogins(), [{ id: LOGIN_1, configDir }]);
  // The last one turns the lane off, which the runtime loses too.
  await harness.invoke("removeLogin", host, { loginId: LOGIN_1 });
  assert.equal(harness.replaced.length, 6);
  assert.equal(harness.state.runtime.launchGrants[0].grant, null);
});

// Native dialogs a test answers one at a time, in the order they opened,
// and a folder picker that hands out the folders given, in order.
function heldDialogs(folders = []) {
  const dialogs = {
    shown: [],
    open: [],
    folderPicks: 0,
    picks: 0,
    async showMessageBox(options) {
      dialogs.shown.push(options);
      return await new Promise((resolve) => dialogs.open.push(resolve));
    },
    async pickFile() {
      dialogs.picks += 1;
      return null;
    },
    async pickFolder() {
      dialogs.folderPicks += 1;
      return folders.shift() ?? null;
    },
    answer(button) {
      dialogs.open.shift()(button);
    },
  };
  return dialogs;
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function untilOpen(dialogs, count) {
  while (dialogs.open.length < count) {
    await nextTurn();
  }
}

// Long enough for a call that may not start yet to have started if it could.
async function aWhile() {
  for (let turn = 0; turn < 20; turn += 1) {
    await nextTurn();
  }
}

// A record of these logins, and a runtime started with its grant.
async function runningWithLogins(context, logins) {
  const { claude, binDir } = context.fixture;
  writeConsentRecord(context, { binaryPath: claude, pathEntries: [binDir], env: {}, logins });
  const harness = runtimeHarness(context);
  harness.state.runtime.launchGrants = await context.extensions.resolveLaunchGrants({
    projectId: PROJECT_ID,
    controllerOrigin: CONTROLLER,
    instafyUserId: USER_A,
    consents: context.consents,
  });
  return {
    harness,
    recorded: () => (readConsentRecord(context)?.logins ?? []).map((login) => login.id),
    running: () => grantedLogins(harness.state.runtime.launchGrants[0].grant).map((login) => login.id),
  };
}

const outcome = (call) =>
  call.then(
    () => "made",
    (error) => error.code ?? error.message,
  );

test("Keep working on one consent change never undoes another, since a module's consent changes run one at a time", async () => {
  const context = setup();
  const { secondConfigDir, home } = context.fixture;
  const teamFolder = path.join(home, ".claude-team");
  fs.mkdirSync(teamFolder, { mode: 0o700 });
  const { harness, recorded, running } = await runningWithLogins(context, [
    recordLogin(LOGIN_1),
    recordLogin(LOGIN_2, secondConfigDir),
  ]);
  const dialogs = heldDialogs([teamFolder]);
  const host = hostFor({ consents: context.consents, dialogs });

  // The reviewer's case. Add a login for L3, its consent dialog open.
  const adding = outcome(harness.invoke("addLogin", host, { loginId: LOGIN_3, label: "Team", folder: "choose" }));
  await untilOpen(dialogs, 1);
  // Remove from this computer for L2 waits for it, end to end.
  const removing = outcome(harness.invoke("removeLogin", host, { loginId: LOGIN_2 }));
  await aWhile();
  assert.deepEqual(recorded(), [LOGIN_1, LOGIN_2]);
  assert.equal(harness.replaced.length, 0);
  // A status read does not wait for the dialog.
  assert.deepEqual(
    (await harness.invoke("status", host)).logins.map((login) => login.id),
    [LOGIN_1, LOGIN_2],
  );

  // The person confirms L3 while a turn runs and keeps working, so L3 is put
  // back. Only then does the removal run, and its replacement is made.
  harness.state.decisions = ["kept", "replaced"];
  dialogs.answer(0);
  assert.equal(await adding, "desktop_extension_change_not_made");
  assert.equal(await removing, "made");
  assert.deepEqual(recorded(), [LOGIN_1]);
  assert.deepEqual(running(), [LOGIN_1]);
  assert.equal(harness.replaced.length, 2);
  // The removed login stays removed: a status read replaces nothing and grants it nowhere.
  await harness.invoke("status", host);
  assert.equal(harness.replaced.length, 2);
  assert.deepEqual(grantedLogins(await context.grantFor(USER_A)).map((login) => login.id), [LOGIN_1]);
});

test("two Add a login calls run one after the other, so keeping the work on either undoes only that one", async () => {
  for (const [first, second, left] of [
    ["kept", "replaced", [LOGIN_1, LOGIN_3]],
    ["replaced", "kept", [LOGIN_1, LOGIN_2]],
  ]) {
    const context = setup();
    const { secondConfigDir, home } = context.fixture;
    const teamFolder = path.join(home, ".claude-team");
    fs.mkdirSync(teamFolder, { mode: 0o700 });
    const { harness, recorded, running } = await runningWithLogins(context, [recordLogin(LOGIN_1)]);
    harness.state.decisions = [first, second];
    const dialogs = heldDialogs([secondConfigDir, teamFolder]);
    const host = hostFor({ consents: context.consents, dialogs });
    const outcomeOf = (decision) => (decision === "kept" ? "desktop_extension_change_not_made" : "made");

    const adding = outcome(harness.invoke("addLogin", host, { loginId: LOGIN_2, label: "Personal", folder: "choose" }));
    await untilOpen(dialogs, 1);
    const addingAnother = outcome(
      harness.invoke("addLogin", host, { loginId: LOGIN_3, label: "Team", folder: "choose" }),
    );
    await aWhile();
    // The second has asked nothing yet: no folder picker, no dialog.
    assert.equal(dialogs.folderPicks, 1, first);
    assert.equal(dialogs.shown.length, 1, first);

    dialogs.answer(0);
    assert.equal(await adding, outcomeOf(first), first);
    // Only now does the second pick its folder and ask, about the record the first left.
    await untilOpen(dialogs, 1);
    assert.equal(dialogs.folderPicks, 2, first);
    assert.equal(dialogs.shown[1].message, loginQuestion("Team"), first);
    assert.deepEqual(recorded(), first === "kept" ? [LOGIN_1] : [LOGIN_1, LOGIN_2], first);
    dialogs.answer(0);
    assert.equal(await addingAnother, outcomeOf(second), first);
    assert.deepEqual(recorded(), left, first);
    assert.deepEqual(running(), left, first);
  }
});

test("confirming a moved CA file for the program in use replaces the runtime that holds the old place", async () => {
  const context = setup();
  const harness = runtimeHarness(context);
  const dialogs = fakeDialogs();
  const host = hostFor({ consents: context.consents, dialogs });
  const { claude, caFile, movedCaFile, configDir } = context.fixture;
  const runtimeEnv = () => grantedShellValues(harness.state.runtime.launchGrants[0].grant);
  await harness.invoke("detect", host);
  await harness.invoke("enable", host, FIRST_LOGIN);
  assert.equal(harness.replaced.length, 1);
  assert.equal(runtimeEnv().NODE_EXTRA_CA_CERTS, caFile);

  // The person moves the CA file and the export follows it. Find reads the
  // new place, which changes no grant on its own.
  fs.renameSync(caFile, movedCaFile);
  context.useShell("movedCa");
  assert.equal((await harness.invoke("detect", host)).candidatePath, claude);
  assert.equal(harness.replaced.length, 1);

  // Use Claude Code on this computer grants it, so the runtime holding the old place is replaced.
  assert.deepEqual(await harness.invoke("enable", host), {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: configDir }],
  });
  assert.ok(
    dialogs.shown[dialogs.shown.length - 1].detail.includes(`NODE_EXTRA_CA_CERTS=${movedCaFile}`),
  );
  assert.equal(harness.replaced.length, 2);
  assert.deepEqual(runtimeEnv(), {
    ...FOUR_SHELL_VALUES(context.fixture),
    NODE_EXTRA_CA_CERTS: movedCaFile,
  });
});

test("Keep working puts the consent store back and reports the change as not made", async () => {
  const context = setup();
  const harness = runtimeHarness(context);
  const hostA = hostFor({ consents: context.consents });
  await harness.invoke("detect", hostA);
  await harness.invoke("enable", hostA, FIRST_LOGIN);
  assert.equal(harness.replaced.length, 1);
  const before = context.consents.read();

  harness.state.decision = "kept";
  await assert.rejects(harness.invoke("disable", hostA), (error) => {
    assert.equal(error.code, "desktop_extension_change_not_made");
    assert.match(error.message, /not made/);
    return true;
  });
  assert.equal(harness.replaced.length, 2);
  assert.deepEqual(context.consents.read(), before);
  assert.equal((await context.invoke("status", hostA)).consented, true);
  assert.notEqual(await context.grantFor(USER_A), null);

  // A new path the person did not keep shows nowhere.
  const dialogs = fakeDialogs({ pick: context.fixture.otherClaude });
  await assert.rejects(
    harness.invoke("locate", hostFor({ consents: context.consents, dialogs })),
    /not made/,
  );
  assert.equal((await context.invoke("status", hostA)).path, context.fixture.claude);
  assert.equal(
    (await context.grantFor(USER_A)).env.INSTAFY_CLAUDE_CODE_BIN,
    context.fixture.claude,
  );
});

test("a Locate whose login shell gave no answer offers no new values for a record Keep working puts back", async () => {
  const context = setup();
  const { claude, binDir, caFile } = context.fixture;
  // From an earlier Desktop session, so nothing was found in this one.
  writeConsentRecord(context, {
    binaryPath: claude,
    pathEntries: [binDir, "/usr/bin", "/bin"],
    env: { NODE_EXTRA_CA_CERTS: caFile },
  });
  const host = hostFor({ consents: context.consents, dialogs: fakeDialogs({ pick: claude }) });
  const on = {
    supported: true,
    found: true,
    path: claude,
    consented: true,
    logins: [{ id: LOGIN_1, folder: null }],
  };
  const stale = {
    ...on,
    found: false,
    problem: "shell_setting_unusable",
    shellSetting: "NODE_EXTRA_CA_CERTS",
  };
  const runtime = {
    handle: "runtime-1",
    projectId: PROJECT_ID,
    controllerOrigin: CONTROLLER,
    instafyUserId: USER_A,
    launchGrants: await context.extensions.resolveLaunchGrants({
      projectId: PROJECT_ID,
      controllerOrigin: CONTROLLER,
      instafyUserId: USER_A,
      consents: context.consents,
    }),
  };
  // Turn off, held at the "still working" question while `during` runs,
  // then answered with Keep working, which puts the record back.
  const duringKeptTurnOff = async (during) => {
    let decide = null;
    const turningOff = registry
      .invokeDesktopExtensionWithLaunchGrants({
        registry: context.extensions,
        extensionId: claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID,
        methodId: "disable",
        payload: {},
        host,
        withRuntimeLock: async (operation) => await operation(),
        runningRuntime: () => runtime,
        replaceRuntime: () =>
          new Promise((resolve) => {
            decide = resolve;
          }),
      })
      .then(
        () => "made",
        (error) => error.code,
      );
    while (!decide) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await during();
    decide("kept");
    assert.equal(await turningOff, "desktop_extension_change_not_made");
  };
  context.useShell("noMarkers");

  // Meanwhile Locate finds no record, so it reads the login shell, which
  // gives no answer. Put back beside it, the record offers nothing new.
  await duringKeptTurnOff(async () => {
    assert.equal((await context.invoke("locate", host)).consented, false);
  });
  assert.deepEqual(await context.invoke("status", host), on);
  fs.rmSync(caFile);
  assert.deepEqual(await context.invoke("status", host), stale);

  // Nor when Locate takes what a Find whose login shell gave no answer read.
  fs.writeFileSync(caFile, "fixture CA bundle\n");
  fs.chmodSync(caFile, 0o644);
  await duringKeptTurnOff(async () => {
    assert.equal((await context.invoke("detect", host)).consented, false);
    assert.equal((await context.invoke("locate", host)).consented, false);
  });
  fs.rmSync(caFile);
  assert.deepEqual(await context.invoke("status", host), stale);
});

test("a status read during a consent change waits for it, and shows it undone when the work is kept", async () => {
  const context = setup();
  const extensionId = claudeCode.CLAUDE_CODE_DESKTOP_EXTENSION_ID;
  assert.equal(context.extensions.methodIsReadOnly(extensionId, "status"), true);
  for (const method of ["detect", "locate", "enable", "addLogin", "removeLogin", "disable"]) {
    assert.equal(context.extensions.methodIsReadOnly(extensionId, method), false, method);
  }
  // One runtime lock, first come first served, as main.ts's.
  let tail = Promise.resolve();
  const withRuntimeLock = async (operation) => {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  let decide = null;
  const runtime = {
    handle: "runtime-1",
    projectId: PROJECT_ID,
    controllerOrigin: CONTROLLER,
    instafyUserId: USER_A,
    launchGrants: context.extensions.launchGrantsWithoutValues(),
  };
  const hostA = hostFor({ consents: context.consents });
  const invoke = (methodId, payload = {}) =>
    registry.invokeDesktopExtensionWithLaunchGrants({
      registry: context.extensions,
      extensionId,
      methodId,
      payload,
      host: hostA,
      withRuntimeLock,
      runningRuntime: () => runtime,
      // The "still working" question, which the person has not answered yet.
      replaceRuntime: () =>
        new Promise((resolve) => {
          decide = resolve;
        }),
    });

  await invoke("detect");
  const enabling = invoke("enable", FIRST_LOGIN).then(
    () => "made",
    (error) => error.code,
  );
  while (!decide) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The record is written while the person decides.
  assert.equal((await context.invoke("status", hostA)).consented, true);
  const reading = invoke("status");
  decide("kept");
  assert.equal(await enabling, "desktop_extension_change_not_made");
  assert.deepEqual(await reading, {
    supported: true,
    found: true,
    path: context.fixture.claude,
    consented: false,
    logins: NO_LOGINS,
  });
});
