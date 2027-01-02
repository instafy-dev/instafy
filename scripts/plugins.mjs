#!/usr/bin/env node
// Checks plugins and moves them to their newest version.
//
// A plugin is one folder: SKILL.md, the scripts it uses, and .instafy-pack.json, the small file that
// says its version, the settings it asks for and what it can change outside the space
// (docs/Plugins.md). packages/frontend/src/plugins/pluginList.json holds one row per plugin that
// people add from Connect, copied from the plugin's own file at one exact commit. The matching
// pluginFiles.json holds the current and previous file fingerprints for version comparisons.
// packages/runtime-agent/skill-packs.json pins the release of each plugin that comes with the machine
// (docs/Skill-Packs.md).
//
//   node scripts/plugins.mjs check <plugin folder>
//       Says what is wrong with a plugin. In a checkout of its repository, also compared with origin/main.
//   node scripts/plugins.mjs update <name> [--repo instafy-dev/<repo> --path <folder>]
//       Moves a plugin's row to the newest commit on its repository's main that changed the folder.
//       The first time, --repo and --path say where the plugin is. The pin of a plugin that comes with
//       the machine moves to its newest release instead.
//   node scripts/plugins.mjs verify
//       Reads every row again from its commit and fails when one differs.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_PIN, InstallError, MANIFEST, MAX_PACK_BYTES, MAX_PACK_FILES, checkPack, readPackFolder, unpackArchive, validatePin,
} from "./install-skill-packs.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_LIST = path.join(repositoryRoot, "packages", "frontend", "src", "plugins", "pluginList.json");
const PLUGIN_FILES = path.join(path.dirname(PLUGIN_LIST), "pluginFiles.json");

const NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const VERSION = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u;
const SETTING = /^[A-Z][A-Z0-9_]{0,63}$/u;
// Instafy or the machine uses these names itself. A space saves no value under some of them, and a script
// does not get the others (PROXY_ROUTE_ENV_KEYS in packages/runtime-contracts, model_environment.rs and
// isolated_tool_worker.rs in packages/runtime-agent).
const TAKEN_PREFIX = /^(?:CODEX|OPENAI|INSTAFY|CONTROLLER|RUNTIME|ORIGIN|WORKSPACE|LD_|DYLD_|NODE_|PYTHON|RUST|BASH|ZDOT|XDG_|CARGO_|DENO_|V8_|NPM_CONFIG_|GIT_)/u;
const TAKEN_SETTINGS = new Set(`
  HOME PATH USER SHELL ENV TMPDIR TMP TEMP TZ VIRTUAL_ENV RUBYOPT PERL5OPT SSL_CERT_FILE SSL_CERT_DIR
  HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY PROJECT_ID SPACE_ID CONVERSATION_ID
  SUPABASE_ACCESS_TOKEN SUPABASE_SERVICE_ROLE_KEY SUPABASE_JWT_SECRET SERVICE_ROLE_KEY AGENT_KEY AGENT_LOGIN_KEY
  HCLOUD_TOKEN HETZNER_TOKEN HETZNER_PROVIDER_AUTH_TOKEN PROVIDER_AUTH_TOKEN DEV_PROVIDER_AUTH_TOKEN DOCKER_POOL_AUTH_TOKEN
  PROXY_BASE_URL PROXY_SIGNING_SECRET PROXY_CREDENTIAL_LEASE_TOKEN MANAGED_AI_OPENAI_API_KEY PDNS_API_KEY USER_TOKEN_SECRET
  TUNNEL_BROKER_TOKEN TUNNEL_BROKER_HOOK_SECRET BROKER_API_TOKENS RATHOLE_SHARED_TOKEN TOKEN_SIGNING_KEY ACL_HOOK_TOKEN
  CREDENTIAL_ENCRYPTION_KEY CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS PROGRESS_CALLBACK_SECRET EVENT_HOOK_TOKEN
  DESKTOP_RELEASE_GITHUB_TOKEN
`.trim().split(/\s+/u));
const REPO = /^instafy-dev\/[A-Za-z0-9._-]+$/u;
const REQUIRED = ["schema", "name", "version", "description", "license", "settings", "writes"];
const KNOWN = new Set([...REQUIRED, "entry", "capabilities", "connector"]);
// Only a plugin that comes with the machine has these. "tree_sha256" says that it is one.
const MACHINE_LINES = new Set(["skill", "engines", "bin", "activity", "env", "tools", "files", "bytes", "tree_sha256"]);
// The same names as in packages/runtime-agent/src/skill_packs.rs: no plugin may ask the machine for them.
export const RESERVED_SETTING_PREFIXES = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMP", "TEMP", "TZ", "LANG", "LC_", "TERM", "PWD", "LD_", "DYLD_", "NODE_", "NPM_",
  "PYTHON", "RUBY", "PERL", "RUST", "CARGO", "DENO_", "V8_", "BASH", "ZDOT", "XDG_", "GIT_", "SSL_", "HTTP", "ALL_PROXY", "NO_PROXY",
  "PROXY", "CODEX", "OPENAI", "CONTROLLER", "RUNTIME", "ORIGIN", "WORKSPACE", "SUPABASE", "AWS_", "GITHUB", "GH_", "PROJECT_ID",
  "SPACE_ID", "CONVERSATION_ID", "INSTAFY",
];
export const PACK_SETTING_NAMESPACES = ["INSTAFY_LOOKUP_"];
const SETTINGS_HEADER = ["Name", "Sensitive", "What it is", "Where the user gets it"];
const SETTINGS_TABLE = `the table needs the header | ${SETTINGS_HEADER.join(" | ")} |, a line of dashes, and in every row four cells with Yes or No in the second`;
// Instafy never asks for these (refused_secret_class in packages/runtime-agent/src/jobs/card_text.rs, and
// claude_material.rs in packages/runtime-controller), so setup could not get a value.
const REFUSED_SETTING = /PASSWORD|PASSWD|PWD|PASSPHRASE|CARDNUMBER|CCNUMBER|CVV|CVC|MNEMONIC|SEEDPHRASE|RECOVERYPHRASE|CLAUDECODEOAUTHTOKEN/u;
const PIN_SETTING = /(?:^|_)PIN(?:_|$)/u;
// A space never saves these, so a copy would lose them: folders of these names (packages/git-service/src/policy.rs),
// anything called like that (is_sync_reserved_path in packages/origin-http-server/src/git.rs), and files that
// hold a secret (is_secret_path in its publish_policy.rs).
const UNSAVED_FOLDER = /^(?:\.next|dist|build|target|\.turbo|\.vercel|\.cache|\.vite|coverage|playwright-report|test-results|\.supabase)$/u;
const UNSAVED_NAME = /^(?:node_modules|\.pnpm-store|tmp|\.bind)$/iu;
const UNSAVED_FILE = /^(?:\.env(?!\.(?:example|sample|template)$).*|.*\.(?:pem|key)|id_(?:rsa|ed25519|ecdsa).*|\.npmrc|\.pypirc|\.netrc|\.credentials\.json)$/iu;
// A machine lists a larger file without its fingerprint (MAX_LISTED_BLOB_BYTES in packages/origin-http-server/src/workspace_git.rs).
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// Nor what its own .gitignore names, and many projects' names these.
const OFTEN_IGNORED_FOLDER = /^(?:bin|downloads|eggs|env|lib|lib64|logs|obj|out|parts|sdist|var|venv|wheels)$/iu;
// Studio shows a plugin's words as they are, and nothing would keep such a promise.
const PROMISE = /\b(?:safe(?:ly|r|st)?|secure(?:ly)?|reviewed|without asking|never changes|please)\b/iu;

class PluginError extends Error {}

// What nobody ships: left behind by Git, npm and the Finder.
const LEFT_THERE = new Set([".git", "node_modules", ".DS_Store"]);
const WITHOUT = "without links, line breaks, em dashes and < > [ ] `";
const CLAUDE_ADDRESS = `its address has the word "claude" in it: an import adds a note to the guide of such a plugin`;

/// One plain sentence or phrase, as Studio prints it: no link, no markup, no line break or hidden
/// character, and no em dash.
function isShownText(value, most) {
  return typeof value === "string" && value !== "" && value.trim() === value && [...value].length <= most
    && !/[\p{C}\p{Zl}\p{Zp}\u2014<>`[\]]|https?:|www\./iu.test(value);
}

// Imported files never register connectors. Only the pinned, reviewed row reaches Studio.
function checkPresentation({ connector: card, capabilities: caps, tree_sha256: machine }, expect) {
  const shape = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));
  const terms = (values, valid = word => isShownText(word, 64) && word === word.toLowerCase()) =>
    Array.isArray(values) && values.length > 0 && values.length <= 32 &&
    values.every(valid) && new Set(values).size === values.length;
  if (caps !== undefined) {
    expect(shape(caps, ["browser", "api", "view"]) && Object.keys(caps).length > 0 &&
      (caps.browser === undefined || caps.browser === "personal") &&
      (caps.api === undefined || caps.api === true) && (caps.view === undefined || caps.view === true),
    '"capabilities" accepts browser: "personal", api: true and view: true');
  }
  if (card === undefined) {
    expect(!caps?.browser, "personal browsing needs a connector with linkHosts");
    return;
  }
  expect(!machine && !!caps, "only an installable plugin with capabilities can declare a connector");
  const fields = ["name", "category", "icon", "keywords", "order", "featured", "region", "linkHosts", "aliases", "offer"];
  if (!shape(card, fields)) return expect(false, '"connector" must contain only known display fields');
  const { name, category, icon, keywords, order, featured, region, linkHosts, aliases, offer } = card;
  expect(isShownText(name, 48) && terms(keywords) && ["chat", "docs", "code", "finance", "design", "email", "files"].includes(category),
    "connector needs a display name, category and lowercase keywords");
  expect(icon === undefined || ["mail", "cube", "cube-scan", "freefinance", "notion"].includes(icon), "unknown connector icon");
  expect((order === undefined || (Number.isInteger(order) && order > 0 && order < 1000)) &&
    (featured === undefined || typeof featured === "boolean") &&
    (region === undefined || isShownText(region, 48)), "invalid connector order, featured flag or region");
  if (caps?.browser || linkHosts !== undefined) {
    expect(terms(linkHosts, host => typeof host === "string" && host.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(host)), "connector needs bare lowercase linkHosts");
  }
  expect(aliases === undefined || (caps?.browser && terms(aliases)), "aliases must be lowercase names for private browsing");
  if (offer !== undefined) {
    expect(shape(offer, ["phrases", "extensions"]) && terms(offer.phrases) &&
      (offer.extensions === undefined || terms(offer.extensions, ext => typeof ext === "string" && /^[a-z0-9]{1,16}$/u.test(ext))),
    "connector offer needs lowercase phrases and optional file extensions");
  }
}

function tableCells(line) {
  const text = line.trim();
  return text.startsWith("|") ? text.replace(/^\||\|$/gu, "").split(/(?<!\\)\|/u).map((cell) => cell.trim()) : null;
}

/// The names in the guide's settings table. The key card takes its words from the same table
/// (packages/runtime-agent/src/jobs/skill_declaration.rs) and skips one that is not in this form.
function guideSettings(guide) {
  const rows = guide.split(/\r?\n/u).map(tableCells);
  const header = rows.findIndex((cells, at) => isDeepStrictEqual(cells, SETTINGS_HEADER)
    && rows[at + 1]?.length === cells.length && rows[at + 1].every((cell) => /^:?-+:?$/u.test(cell)));
  if (header < 0) return [];
  const names = [];
  for (const cells of rows.slice(header + 2)) {
    if (!cells) break;
    if (cells.length === SETTINGS_HEADER.length && /^(?:yes|no)\b/iu.test(cells[1])) names.push(cells[0].replace(/^`|`$/gu, ""));
  }
  return names;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/// The JSON object in a file, or what is wrong with it.
function parseObject(bytes) {
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    return isObject(value) ? { object: value } : { object: null, problem: "must be a JSON object" };
  } catch (error) {
    return { object: null, problem: `is not JSON: ${error.message}` };
  }
}

/// Whether a machine passes its own settings of this name, like UW_DEBUG or UW_*, to a plugin.
export function isMachineSetting(pattern) {
  if (typeof pattern !== "string") return false;
  const name = pattern.replace(/\*$/u, "");
  const many = name !== pattern;
  if (!SETTING.test(name) || (many && !/.{2}_$/u.test(name))) return false;
  if (PACK_SETTING_NAMESPACES.some((namespace) => name.startsWith(namespace))) return true;
  return !RESERVED_SETTING_PREFIXES.some((reserved) => name.startsWith(reserved) || (many && reserved.startsWith(name)));
}

/// What is wrong with a plugin that comes with the machine: first what the installer refuses, then what
/// only the runtime does (load_pack in packages/runtime-agent/src/skill_packs.rs, space_skill in its
/// jobs/runtime_pack_files.rs). With a mistake of the second kind every build passes, and then no space gets it.
function machineProblems(files, name, manifest) {
  const { skill, engines, env = [], bin } = manifest;
  const problems = [];
  try {
    const { activityProblem } = checkPack(files, { name });
    if (activityProblem) problems.push(`the runtime would drop its activity labels: ${activityProblem}`);
  } catch (error) {
    if (!(error instanceof InstallError)) throw error;
    const problem = error.message.replace(`${name}: `, "");
    problems.push(problem.includes("tree_sha256") ? `${problem}; run the manifest script of its repository` : problem);
  }
  // JavaScript also reads a file with two "version" lines, and the runtime does not.
  if (!files.get(MANIFEST).equals(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))) problems.push(`${MANIFEST} must be exactly what the manifest script of its repository writes`);
  if (skill !== "SKILL.md") problems.push(`"skill" must be "SKILL.md"`);
  if (engines !== undefined && !/^>=\d+(?:\.\d+){0,2}$/u.test(engines?.node ?? "")) problems.push(`"engines" must be like {"node": ">=22"}`);
  const listed = Array.isArray(env) && env.length <= 32;
  if (!listed) problems.push(`"env" must list at most 32 names`);
  for (const pattern of listed ? env.filter((pattern) => !isMachineSetting(pattern)) : []) {
    problems.push(`"env" has ${JSON.stringify(pattern)}; it takes names like UW_DEBUG or UW_*, and none that the machine or the runtime uses`);
  }
  // A space gets at most 12,000 bytes: the guide, a note of at most 512 bytes and the names of the commands.
  const named = Object.keys(bin ?? {}).reduce((sum, command) => sum + command.length + 4, 0);
  const most = 12_000 - 512 - (named > 0 ? 44 + named : 0);
  const { length } = files.get("SKILL.md");
  if (length > most) problems.push(`SKILL.md has ${length} bytes, and a space gets it only up to ${most}`);
  return problems;
}

/// What is wrong with a plugin, one plain line each. `files` maps every file's path in the plugin's
/// folder to its bytes; `name` is the folder's name.
export function checkPlugin(files, name) {
  const problems = [];
  const expect = (holds, problem) => {
    if (!holds) problems.push(problem);
  };

  const { object: manifest, problem } = files.has(MANIFEST) ? parseObject(files.get(MANIFEST)) : { object: null };
  if (!manifest) return { manifest, problems: [files.has(MANIFEST) ? `${MANIFEST} ${problem}` : `${name} has no ${MANIFEST}`] };
  const withMachine = manifest.tree_sha256 !== undefined;
  for (const key of Object.keys(manifest)) {
    const only = MACHINE_LINES.has(key) ? `only for a plugin that comes with the machine, which has "tree_sha256" too` : "not a line it can have";
    expect(KNOWN.has(key) || (withMachine && MACHINE_LINES.has(key)), `${MANIFEST}: ${JSON.stringify(key)} is ${only}`);
  }
  for (const key of REQUIRED) expect(Object.hasOwn(manifest, key), `${MANIFEST}: "${key}" is missing`);
  if (problems.length > 0) return { manifest, problems };

  checkPresentation(manifest, expect);
  const { entry, settings, writes } = manifest;
  expect(manifest.schema === 1, `"schema" must be 1`);
  expect(NAME.test(name) && manifest.name === name, `"name" must be the folder's name, ${JSON.stringify(name)}, in small letters, digits and dashes`);
  expect(!/claude/iu.test(name), CLAUDE_ADDRESS);
  expect(typeof manifest.version === "string" && VERSION.test(manifest.version), `"version" must be three numbers, like 1.4.0`);
  expect(isShownText(manifest.description, 200) && manifest.description.endsWith("."), `"description" must be plain sentences with a full stop at the end, at most 200 characters, ${WITHOUT}`);
  expect(typeof manifest.license === "string" && /^[A-Za-z0-9.+-]{1,40}$/u.test(manifest.license), `"license" must be a short name, like MIT`);
  expect(entry === undefined || (typeof entry === "string" && /^[A-Za-z0-9._/-]+\.mjs$/u.test(entry) && files.has(entry)), `"entry" must be an .mjs file of the plugin, written without ./`);
  const settingsHold = Array.isArray(settings) && settings.length <= 16 && settings.every((setting) => typeof setting === "string" && SETTING.test(setting)) && new Set(settings).size === settings.length;
  expect(settingsHold, `"settings" must list at most 16 different names like NOTION_API_KEY, or be []`);
  for (const setting of settingsHold ? settings : []) {
    const refused = REFUSED_SETTING.test(setting.replaceAll("_", "")) || PIN_SETTING.test(setting);
    expect(!refused, `${setting}: Instafy never asks for a password, a PIN, a card number, a recovery phrase or a Claude sign-in`);
    expect(refused || !(TAKEN_PREFIX.test(setting) || TAKEN_SETTINGS.has(setting)), `${setting}: Instafy uses this name itself; choose another, like APP_${setting}`);
  }
  expect(
    Array.isArray(writes) && writes.length <= 8 && writes.every((write) => isShownText(write, 80) && /^\p{Lu}\p{Ll}/u.test(write) && !write.endsWith(".")),
    `"writes" must list at most 8 things like "Create a page", or be []. Each starts with a capital and a small letter, and has at most 80 characters, no full stop at the end, and is ${WITHOUT}`,
  );
  const promise = PROMISE.exec([manifest.description, writes].flat().join("\n"))?.[0];
  expect(!promise, `"description" and "writes" must not say "${promise}"; say only what the plugin does`);

  const rawGuide = files.get("SKILL.md");
  if (!rawGuide) {
    problems.push(`${name} has no SKILL.md`);
  } else if (!isUtf8(rawGuide)) {
    problems.push("SKILL.md must be UTF-8 text");
  } else {
    const guide = rawGuide.toString("utf8");
    // The runtime reads this part line by line (parse_skill_front_matter in packages/runtime-agent/src/jobs/mod.rs).
    const top = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(guide)?.[1].split(/\r?\n/u) ?? [];
    const unread = top.find((line) => !/^[\w-]+:[ \t]+(?!(?:""|'')[ \t]*$)[^\s>|#]/u.test(line));
    expect(unread === undefined, `SKILL.md: Octo reads each line between the two --- by itself, so it must have a name and its whole text, and this one does not: ${unread}`);
    expect(top.some((line) => line.trimEnd() === `name: ${name}`), `SKILL.md must start with the line name: ${name}`);
    expect(top.some((line) => line.startsWith("description:")), "SKILL.md must start with a description too, because Octo finds the plugin by it");
    // An import changes such a guide (packages/runtime-agent/src/jobs/skills.rs), so no copy would match
    // the version it came from.
    expect(!guide.includes("\r") && guide.endsWith("\n"), "SKILL.md must end with a line break and have no Windows line breaks");
    expect(!/\.claude\/|claude code|anthropic/iu.test(guide), "SKILL.md must not mention Claude Code, .claude/ or Anthropic: an import adds a note to such a guide");
    if (settingsHold) {
      const described = guideSettings(guide);
      for (const setting of settings) expect(described.includes(setting), `SKILL.md has no row for ${setting} in its settings table; ${SETTINGS_TABLE}`);
      for (const setting of described) expect(settings.includes(setting), `"settings" leaves out ${setting}, which the table in SKILL.md describes`);
    }
  }

  // The version stands in one place. A second one would only go out of date. And only from a lock file with
  // the same packages does npm install the versions that were tried.
  const said = ["package.json", "package-lock.json"].map((file) => {
    if (!files.has(file)) return null;
    const { object, problem } = parseObject(files.get(file));
    if (problem) problems.push(`${file} ${problem}`);
    return object;
  });
  expect(said[0]?.version === undefined, `package.json must not say a version; ${MANIFEST} does`);
  expect(said[1]?.version === undefined && said[1]?.packages?.[""]?.version === undefined, "package-lock.json must not say this folder's version; run npm install in it");
  const packages = said[0]?.dependencies ?? {};
  expect(Object.keys(packages).length === 0 || isDeepStrictEqual(said[1]?.packages?.[""]?.dependencies, packages), "package-lock.json must have the packages that package.json lists; run npm install in the folder");
  const bytes = [...files.values()].reduce((sum, file) => sum + file.length, 0);
  expect(files.size <= MAX_PACK_FILES && bytes <= MAX_PACK_BYTES, `the folder must stay within ${MAX_PACK_FILES} files and ${MAX_PACK_BYTES / 1024 / 1024} MB`);
  for (const [file, content] of files) {
    // Setup stops on a disabled copy, and a second guide can collide on Desktop.
    expect(file === "SKILL.md" || !/^skill(?:\.disabled)?\.md$/iu.test(file), `${file}: keep only SKILL.md at the root of the plugin`);
    expect(/^[A-Za-z0-9._@+/-]{1,256}$/u.test(file), `${file}: a file's name may have only letters without accents, digits and . _ @ + -, and with its folders at most 256 characters`);
    expect(withMachine || content.length <= MAX_FILE_BYTES, `${file}: no file may be over 2 MB, or Studio could not tell an edited copy from an untouched one`);
    const parts = file.split("/");
    const folders = parts.slice(0, -1);
    expect(!folders.some((part) => UNSAVED_FOLDER.test(part)) && !parts.some((part) => UNSAVED_NAME.test(part)) && !UNSAVED_FILE.test(parts.at(-1)), `${file}: a space never saves a file or folder with this name`);
    expect(withMachine || !folders.some((part) => OFTEN_IGNORED_FOLDER.test(part)), `${file}: many projects' .gitignore names such a folder, and their space would not save it; call it src or scripts`);
  }
  if (withMachine && problems.length === 0) problems.push(...machineProblems(files, name, manifest));
  return { manifest, problems };
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new PluginError(`git ${args[0]} failed: ${error.stderr?.toString("utf8").trim() || error.message}`);
  }
}

/// Runs `use` with a copy of a repository that has nothing but its main branch, so a commit from
/// somebody's fork, which GitHub also shows under our address, is not in it.
function withRepository(url, use) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-plugins-"));
  try {
    // Not a bare copy: Git refuses those when safe.bareRepository is explicit, its default from 3.0 on.
    git(["clone", "--quiet", "--no-checkout", "--single-branch", "--branch", "main", url, directory]);
    // An import takes every file as it is saved, so `git archive` must not leave out or change one
    // because the repository's .gitattributes says so.
    const info = path.join(directory, ".git", "info");
    fs.mkdirSync(info, { recursive: true });
    fs.writeFileSync(path.join(info, "attributes"), "* -export-ignore -export-subst -text !eol -ident !working-tree-encoding !filter\n");
    return use(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const isNewer = (version, other) => {
  const [a, b] = [version, other].map((text) => text.split(".").map(Number));
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] > b[at];
};

/// Every state that main had with a change in the plugin's folder, newest first. A merged branch counts
/// once, as its merge: nobody could get the commits in between from main.
function commitsOf(directory, folder, main = "main") {
  return git(["rev-list", "--first-parent", main, "--", folder], directory).toString("utf8").split("\n").filter(Boolean);
}

/// The Git fingerprint of every file in a plugin's folder at a commit. A space's file listing has the
/// same ones, so Studio can tell which version a space has.
function fingerprints(directory, folder, commit) {
  const lines = git(["ls-tree", "-r", "-z", commit, "--", `${folder}/`], directory).toString("utf8").split("\0").filter(Boolean);
  // "<mode> <type> <fingerprint>\t<path>"
  return new Map(lines.map((line) => [line.slice(line.indexOf("\t") + folder.length + 2), line.split(/[ \t]/u)[2]]));
}

const fingerprint = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const fingerprintsOf = (files) => new Map([...files].map(([file, bytes]) => [file, fingerprint(bytes)]));

/// The small file of a plugin at a commit or tag, or null when it has none that says a version.
function smallFile(directory, folder, commit, files) {
  const listed = files?.has(MANIFEST) ?? git(["ls-tree", "--name-only", commit, "--", `${folder}/${MANIFEST}`], directory).length > 0;
  const manifest = listed ? parseObject(git(["cat-file", "blob", `${commit}:${folder}/${MANIFEST}`], directory)).object : null;
  return manifest && VERSION.test(manifest.version ?? "") ? manifest : null;
}

/// The tags on main like v1.4.0, newest version first.
function tagsOf(directory, main = "main", ...only) {
  const tags = git(["tag", "--merged", main, ...only, "--list", "v*"], directory).toString("utf8").split("\n").filter((tag) => VERSION.test(tag.slice(1)));
  return tags.sort((a, b) => (isNewer(a.slice(1), b.slice(1)) ? -1 : 1));
}

/// The releases of a plugin that comes with the machine, newest first: the tags on main that are named
/// after the version its small file says there.
function releasesOf(directory, folder, main) {
  return tagsOf(directory, main).filter((tag) => smallFile(directory, folder, tag)?.version === tag.slice(1));
}

/// A version against the `commits` before it: what is wrong, which of them had a small file, and which
/// other fingerprints each file had. `files` are the version's own fingerprints. A commit with exactly
/// these files is this version too.
function compareWithOlder(directory, folder, { manifest, files }, commits) {
  const problems = [];
  const earlier = [];
  const older = new Map();
  for (const commit of commits) {
    const then = fingerprints(directory, folder, commit);
    for (const [file, was] of then) {
      if (was === files.get(file)) continue;
      if (!older.has(file)) older.set(file, new Set());
      older.get(file).add(was);
    }
    const before = smallFile(directory, folder, commit, then);
    if (!before) continue;
    earlier.push(commit);
    if (!isNewer(manifest.version, before.version) && !isDeepStrictEqual(then, files)) problems.push(`its files changed since ${commit.slice(0, 12)} said version ${before.version}; raise the version above that`);
    // The person's key is saved under this name, so the script has to go on reading it.
    const gone = [before.settings].flat().filter((setting) => typeof setting === "string" && !manifest.settings.includes(setting));
    for (const setting of gone) problems.push(`version ${before.version} asked for ${setting}; keep it in "settings" and in the guide's table, because people may have saved a value under it`);
  }
  return { problems: [...new Set(problems)], earlier, older };
}

/// A plugin at `commit`, checked by itself and against the versions `before` it.
function readVersion(directory, name, { repo, path: folder }, commit, before, at = commit.slice(0, 12)) {
  const refuse = (problems) => {
    if (problems.length > 0) throw new PluginError([`its files at ${at} do not pass the check`, ...problems].join("\n  - "));
  };
  const unpacked = unpackArchive(git(["archive", "--format=tar.gz", commit, "--", folder], directory), { name, path: folder, commit }).files;
  const { manifest, problems } = checkPlugin(unpacked, name);
  // An import looks for this word in the whole address.
  if (/claude/iu.test(`${repo}/${path.posix.dirname(folder)}`)) problems.push(CLAUDE_ADDRESS);
  const files = fingerprints(directory, folder, commit);
  for (const file of files.keys()) if (!unpacked.has(file)) problems.push(`${file} is a repository of its own (a submodule), and an import would leave it out`);
  refuse(problems);
  const { problems: changes, earlier, older } = compareWithOlder(directory, folder, { manifest, files }, before);
  refuse(changes);
  return { manifest, files, earlier, older };
}

/// The plugin's row as its folder says it at `commit`.
function readRow(directory, name, { repo, path: folder }, commits, commit) {
  const at = commits.indexOf(commit);
  if (at < 0) throw new PluginError(`${commit} is not a commit on the main branch of ${repo} that changed ${folder}`);
  const { manifest, files, earlier, older } = readVersion(directory, name, { repo, path: folder }, commit, commits.slice(at + 1));
  if (manifest.tree_sha256 !== undefined) throw new PluginError(`${name} comes with the machine, as its "tree_sha256" says, so it gets a pin and no row in this list`);
  const { version, description, license, entry, settings, writes, capabilities, connector } = manifest;
  if (["github", "other", "slack", "discord"].includes(name)) throw new PluginError(`${name} is already a Studio action`);
  if (!connector || !capabilities) throw new PluginError(`${name} needs a connector and capabilities before it can be listed`);
  return {
    repo, path: folder, commit, version, description, license, ...(entry === undefined ? {} : { entry }), settings, writes, capabilities, connector,
    files: Object.fromEntries(files), older: Object.fromEntries([...older].map(([file, ids]) => [file, [...ids]])), earlier,
  };
}

/// What `update` would refuse once a folder on disk is on main, or why nobody can say yet. Nothing to say
/// outside a checkout, for a plugin that is a repository of its own (the list has none) and for a new
/// plugin. A plugin that comes with the machine may collect changes until its next release.
function compareWithMain(folder, files, manifest) {
  let checkout;
  let place;
  try {
    checkout = git(["rev-parse", "--show-toplevel"], folder).toString("utf8").trim();
    place = git(["rev-parse", "--show-prefix"], folder).toString("utf8").trim().replace(/\/$/u, "");
  } catch {
    return { problems: [] };
  }
  if (!place) return { problems: [] };
  try {
    const released = manifest.tree_sha256 !== undefined;
    const before = (released ? releasesOf : commitsOf)(checkout, place, "origin/main");
    if (released && before.length === 0) throw new PluginError("this checkout has no tag of a release (git fetch --tags gets them)");
    return compareWithOlder(checkout, place, { manifest, files: fingerprintsOf(files) }, before);
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    return { problems: [], unknown: error.message };
  }
}

const githubUrl = (repo) => `https://github.com/${repo}.git`;

function checkPlace(name, { repo, path: folder }) {
  if (!NAME.test(name)) throw new PluginError(`${JSON.stringify(name)} is not a plugin's name`);
  if (typeof repo !== "string" || !REPO.test(repo)) throw new PluginError(`${repo}: the list holds only plugins from instafy-dev repositories, written like instafy-dev/skills`);
  if (typeof folder !== "string" || path.posix.basename(folder) !== name || path.posix.normalize(folder) !== folder || /^(?:\/|\.\.)/u.test(folder)) {
    throw new PluginError(`${folder} is not the path of a folder called ${name}`);
  }
  // Connect pastes the path into a command. The runtime compares the URL
  // segments literally with GitHub's tree, without decoding them.
  const pathname = `/${repo}/tree/main/${folder}`;
  if (new URL(`https://github.com${pathname}`).pathname !== pathname) {
    throw new PluginError(`${folder} must appear unchanged in a GitHub URL`);
  }
}

/// The list with one plugin's row at the newest commit, and what changed in it.
export function updatePlugin(list, name, { repo, path: folder } = {}, { cloneUrl = githubUrl } = {}) {
  const old = Object.hasOwn(list.plugins, name) ? list.plugins[name] : null;
  const place = { repo: repo ?? old?.repo, path: folder ?? old?.path };
  if (!place.repo || !place.path) throw new PluginError(`${name} is not in the list yet; say where it is with --repo and --path`);
  checkPlace(name, place);
  if (old && (place.repo !== old.repo || place.path !== old.path)) {
    throw new PluginError(`${name} is listed from ${old.path} in ${old.repo} and has to stay there: Studio knows its older versions by their commits`);
  }
  const row = withRepository(cloneUrl(place.repo), (directory) => {
    if (git(["ls-tree", "main", "--", place.path], directory).length === 0) {
      throw new PluginError(`${place.repo} has no ${place.path} on its main branch${old ? "; a listed plugin's folder cannot move" : ""}`);
    }
    const commits = commitsOf(directory, place.path);
    return readRow(directory, name, place, commits, commits[0]);
  });
  const plugins = Object.fromEntries(Object.entries({ ...list.plugins, [name]: row }).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { list: { schema: 1, plugins }, old, row, ...whatIsNew(row, old) };
}

const whatIsNew = (now, before) => {
  const added = (key) => now[key].filter((value) => !before?.[key]?.includes(value));
  return { newSettings: added("settings"), newWrites: added("writes") };
};

async function downloadArchive(url) {
  const response = await fetch(url);
  if (!response.ok) throw new PluginError(`${url} answered ${response.status}; the release needs this archive`);
  return Buffer.from(await response.arrayBuffer());
}

/// The pins with one plugin at its newest release, and what changed in it. Also a newer tag that is no
/// release because its small file still says an older version, and the version on main when that one still
/// waits for its release.
export async function updatePin(pins, name, { cloneUrl = githubUrl, download = downloadArchive } = {}) {
  const old = pins.packs.find((pack) => pack.name === name);
  checkPlace(name, old);
  const { repo, path: folder } = old;
  const { manifest, files, commit, tag, before, leftOut, onMain } = withRepository(cloneUrl(repo), (directory) => {
    const [tag, ...earlier] = releasesOf(directory, folder);
    if (!tag) throw new PluginError(`${repo} has no release of ${name}: a tag on main like v1.4.0, with that version in ${folder}/${MANIFEST}`);
    const commit = git(["rev-parse", `${tag}^{commit}`], directory).toString("utf8").trim();
    const before = old.commit ? smallFile(directory, folder, old.commit) : null;
    // The pinned commit counts as earlier too, or a tag that was moved or deleted would take the pin back unseen.
    const version = readVersion(directory, name, old, commit, old.commit ? [old.commit, ...earlier] : earlier, tag);
    const onMain = smallFile(directory, folder, "main")?.version;
    // A repository can hold several plugins, so a newer tag counts only when this folder changed since the
    // release, or when it is the tag that main waits for.
    const newer = tagsOf(directory, "main", "--contains", tag).find((other) => isNewer(other.slice(1), tag.slice(1))
      && (other === `v${onMain}` || !isDeepStrictEqual(fingerprints(directory, folder, other), version.files)));
    return {
      ...version, commit, tag, before, onMain,
      leftOut: newer && { tag: newer, version: smallFile(directory, folder, newer)?.version ?? "no version" },
    };
  });
  const url = `https://github.com/${repo}/releases/download/${tag}/${name}-${tag}.tar.gz`;
  const archive = await download(url);
  const row = {
    name, repo, version: manifest.version, tag, commit, path: folder, url,
    sha256: createHash("sha256").update(archive).digest("hex"), tree_sha256: manifest.tree_sha256, license: manifest.license,
  };
  if (!isDeepStrictEqual(fingerprintsOf(unpackArchive(archive, row).files), files)) throw new PluginError(`${url} does not have the files of its tag`);
  validatePin({ ...pins, packs: [row] });
  const list = { ...pins, packs: pins.packs.map((pack) => (pack === old ? row : pack)) };
  return { list, old, row, ...whatIsNew(manifest, before), leftOut, unreleased: onMain && isNewer(onMain, row.version) ? onMain : null };
}

/// Reads every row again from its commit. Returns what is wrong, and how many newer commits each
/// plugin has.
export function verifyList(list, { cloneUrl = githubUrl } = {}) {
  const problems = [];
  const newer = {};
  if (list?.schema !== 1 || !isObject(list.plugins)) return { problems: ["the plugin list must be {schema: 1, plugins: {...}}"], newer };
  if (!Object.keys(list.plugins).length) return { problems: ["The plugin list is empty."], newer };
  const noting = (name, step) => {
    try {
      step();
    } catch (error) {
      if (!(error instanceof PluginError || error instanceof InstallError)) throw error;
      problems.push(`${name}: ${error.message}`);
    }
  };
  const byRepo = new Map();
  for (const [name, row] of Object.entries(list.plugins)) {
    noting(name, () => {
      checkPlace(name, row);
      if (!byRepo.has(row.repo)) byRepo.set(row.repo, []);
      byRepo.get(row.repo).push([name, row]);
    });
  }
  for (const [repo, rows] of byRepo) {
    withRepository(cloneUrl(repo), (directory) => {
      for (const [name, row] of rows) {
        noting(name, () => {
          const commits = commitsOf(directory, row.path);
          if (!isDeepStrictEqual(readRow(directory, name, row, commits, row.commit), row)) {
            throw new PluginError(`the row is not what the plugin says at ${row.commit.slice(0, 12)}; run: node scripts/plugins.mjs update ${name}`);
          }
          newer[name] = commits.indexOf(row.commit);
        });
      }
    });
  }
  return { problems, newer };
}

/// A plugin's folder on disk, and what in it is not in Git, which is all right for a log and not for a
/// script. Left out is what Git ignores, and what trying the plugin or looking at it on a Mac leaves there.
function readFolder(folder) {
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new PluginError(`${folder} is not a folder`);
  const others = (...ignored) => {
    try {
      const listed = git(["ls-files", "-z", "--others", "--exclude-standard", "--directory", ...ignored], folder).toString("utf8").split("\0");
      return listed.filter((file) => !["", "./"].includes(file) && !LEFT_THERE.has(path.posix.basename(file)));
    } catch {
      return [];
    }
  };
  const ignored = new Set(others("--ignored"));
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-plugins-")), "plugin");
  try {
    fs.cpSync(folder, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (from) => {
        const file = path.relative(folder, from).split(path.sep).join("/");
        return !LEFT_THERE.has(path.basename(from)) && !ignored.has(file) && !ignored.has(`${file}/`);
      },
    });
    return { files: readPackFolder(copy), notInGit: [...ignored, ...others()] };
  } finally {
    fs.rmSync(path.dirname(copy), { recursive: true, force: true });
  }
}

const readList = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeList = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

// Chat needs the cards. Only a version comparison needs the file history.
function readCatalog() {
  const list = readList(PLUGIN_LIST);
  const history = readList(PLUGIN_FILES);
  if (!isObject(list?.plugins) || !isObject(history)) {
    throw new PluginError("The plugin list and file history must be JSON objects keyed by plugin name.");
  }
  if (!isDeepStrictEqual(Object.keys(list.plugins).sort(), Object.keys(history).sort())) {
    throw new PluginError("pluginList.json and pluginFiles.json must name the same plugins");
  }
  for (const [name, row] of Object.entries(list.plugins)) {
    if (!isObject(row) || "files" in row || "older" in row || !isObject(history[name])
      || !isDeepStrictEqual(Object.keys(history[name]).sort(), ["files", "older"])) {
      throw new PluginError(`${name}: keep files and older only in pluginFiles.json`);
    }
    Object.assign(row, history[name]);
  }
  return list;
}

function writeCatalog(list) {
  const history = {};
  const plugins = {};
  for (const [name, { files, older, ...card }] of Object.entries(list.plugins)) {
    history[name] = { files, older };
    plugins[name] = card;
  }
  writeList(PLUGIN_FILES, history);
  writeList(PLUGIN_LIST, { schema: list.schema, plugins });
}

const USAGE = "Usage: node scripts/plugins.mjs check <folder> | update <name> [--repo <owner/repo> --path <folder>] | verify";

async function main([command, ...rest]) {
  const flags = {};
  const names = [];
  for (let index = 0; index < rest.length; index += 1) {
    const flag = /^--(repo|path)$/u.exec(rest[index])?.[1];
    if (flag && !rest[index + 1]) throw new PluginError(USAGE);
    if (flag) flags[flag] = rest[++index].replace(/\/+$/u, "");
    else names.push(rest[index]);
  }
  if (command === "check" && names.length === 1) {
    const folder = path.resolve(names[0]);
    const { files, notInGit } = readFolder(folder);
    const { manifest, problems } = checkPlugin(files, path.basename(folder));
    const main = problems.length === 0 ? compareWithMain(folder, files, manifest) : { problems };
    const missing = notInGit.length > 0 ? [`not in Git: ${notInGit.join(", ")}`] : [];
    if (main.problems.length > 0) throw new PluginError([...main.problems, ...missing].join("\n"));
    console.log([main.unknown ? `ok, but not compared with origin/main: ${main.unknown}` : "ok", ...missing].join("\n"));
  } else if (command === "update" && names.length === 1) {
    const pins = readList(DEFAULT_PIN);
    const pinned = pins.packs.some((pack) => pack.name === names[0]);
    if (pinned && Object.keys(flags).length > 0) throw new PluginError(`${names[0]} comes with the machine; its pin in ${path.basename(DEFAULT_PIN)} says where it is`);
    const { list, old, row, newSettings, newWrites, leftOut, unreleased } = pinned ? await updatePin(pins, names[0]) : updatePlugin(readCatalog(), names[0], flags);
    if (pinned) writeList(DEFAULT_PIN, list);
    else writeCatalog(list);
    console.log(old?.commit === row.commit ? `${names[0]} ${row.version} is the newest ${pinned ? "release" : "version on main"}.` : `${names[0]} ${old?.version ? `${old.version} -> ` : ""}${row.version}`);
    if (leftOut) console.log(`  ${leftOut.tag} was left out, because its small file says ${leftOut.version}`);
    if (unreleased) console.log(`  main says ${unreleased}, which has no release yet; that needs the tag v${unreleased} on main`);
    for (const setting of newSettings) console.log(`  now asks for ${setting}`);
    for (const write of newWrites) console.log(`  can now change: ${write}`);
    if (old?.commit && old.commit !== row.commit) console.log(`  https://github.com/${row.repo}/compare/${old.commit}...${row.commit}`);
  } else if (command === "verify" && names.length === 0) {
    const { problems, newer } = verifyList(readCatalog());
    if (problems.length > 0) throw new PluginError(problems.join("\n"));
    for (const [name, count] of Object.entries(newer)) console.log(`${name}: ok${count > 0 ? `, ${count} newer ${count === 1 ? "commit" : "commits"} to list` : ""}`);
  } else {
    throw new PluginError(USAGE);
  }
}

// The real path, or a checkout reached through a link would do nothing and still end well.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
