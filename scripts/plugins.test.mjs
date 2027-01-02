import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { DEFAULT_PIN, MANIFEST, MAX_PACK_BYTES, MAX_PACK_FILES, treeDigest } from "./install-skill-packs.mjs";
import {
  PACK_SETTING_NAMESPACES, RESERVED_SETTING_PREFIXES, checkPlugin, isMachineSetting, updatePin, updatePlugin, verifyList,
} from "./plugins.mjs";

const NAME = "group-order";
const PLACE = { repo: "instafy-dev/skills", path: `packs/food/.agents/skills/${NAME}` };
const SMALL_FILE = {
  schema: 1, name: NAME, version: "1.0.0", license: "MIT", entry: "order.mjs",
  description: "Collect what everyone wants and put it in one order.",
  settings: ["SHOP_API_KEY"], writes: ["Fill the shop's basket"],
  capabilities: { api: true },
  connector: { name: "Group Order", category: "chat", keywords: ["lunch"] },
};

function guide(settings = SMALL_FILE.settings) {
  const rows = settings.map((name) => `| \`${name}\` | Yes | The API key of your shop account. | The shop's settings page. |`);
  return ["---", `name: ${NAME}`, "description: Order food as a group.", "---", "", "# Group order", "",
    "| Name | Sensitive | What it is | Where the user gets it |", "| --- | --- | --- | --- |", ...rows, ""].join("\n");
}

/// A plugin's files. `change` replaces lines of the small file; a line set to undefined goes.
function plugin(change = {}, more = {}) {
  const manifest = { ...SMALL_FILE, ...change };
  return { "SKILL.md": guide(manifest.settings), "order.mjs": "// orders\n", [MANIFEST]: JSON.stringify(manifest), ...more };
}

/// The guide with other text on the lines Octo finds the plugin by.
const topped = (line) => plugin({}, { "SKILL.md": guide().replace("description: Order food as a group.", line) });

const asBytes = (files) => new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)]));

/// The files of a plugin that comes with the machine.
function shipped(change = {}, more = {}) {
  const machine = {
    connector: undefined,
    skill: "SKILL.md", engines: { node: ">=22" }, bin: { order: "order.mjs" }, env: ["SHOP_*"],
    activity: { order: { "*": { live: "Ordering", role: "quiet" } } },
  };
  const files = plugin({ settings: [], writes: [], ...machine, ...change }, more);
  const manifest = { ...treeDigest(asBytes(files)), ...JSON.parse(files[MANIFEST]) };
  return { ...files, [MANIFEST]: `${JSON.stringify(manifest, null, 2)}\n` };
}

function problemsOf(files) {
  return checkPlugin(asBytes(files), NAME).problems;
}

test("only reviewed data can describe a private browser connector", () => {
  const capabilities = { browser: "personal" };
  const connector = { ...SMALL_FILE.connector, linkHosts: ["orders.example"], aliases: ["lunch shop"] };
  const guide = (card, caps = capabilities) => problemsOf(plugin({ connector: card, capabilities: caps }));
  assert.deepEqual(guide(connector), []);
  assert.match(guide(connector, { browser: "workspace" }).join(), /capabilities/);
  assert.match(guide({ ...connector, auth: { kind: "oauth" } }).join(), /display fields/);
  for (const linkHosts of [[], undefined, ["*.example"], ["shop.example/path"]]) {
    assert.match(guide({ ...connector, linkHosts }).join(), /linkHosts/);
  }
  assert.match(guide({ ...connector, offer: { phrases: [""] } }).join(), /offer/);
});

test("a complete plugin has no problems, with and without settings, changes and a script", () => {
  assert.deepEqual(problemsOf(plugin()), []);
  assert.deepEqual(problemsOf({ "SKILL.md": guide([]), [MANIFEST]: JSON.stringify({ ...SMALL_FILE, settings: [], writes: [], entry: undefined }) }), []);
  // Close to what is refused, and fine.
  const settings = ["SHOP_PINNED_LIST", "HOMEASSISTANT_TOKEN", "GITHUB_TOKEN", "APP_OPENAI_API_KEY"];
  assert.deepEqual(problemsOf(plugin({ settings }, { ".env.example": "SHOP_PINNED_LIST=\n", build: "", "docs/coverage": "", "src/tmp.mjs": "" })), []);
  assert.deepEqual(problemsOf(topped('description: "Order: food, #1."\nrouting_keywords: [lunch, basket]\nallowed-tools: Bash')), []);
  assert.deepEqual(problemsOf(plugin({ description: "Look up food safety recalls.", writes: ["Order from Safeway"] })), []);
  const packages = { dependencies: { b: "2.0.0", a: "1.0.0" } };
  assert.deepEqual(problemsOf(plugin({}, {
    "package.json": JSON.stringify(packages), "package-lock.json": JSON.stringify({ packages: { "": { dependencies: { a: "1.0.0", b: "2.0.0" } } } }),
  })), []);
});

test("a plugin that comes with the machine may have more lines", () => {
  assert.deepEqual(problemsOf(shipped()), []);
  assert.deepEqual(problemsOf(shipped({ engines: undefined, bin: undefined, activity: undefined, env: undefined })), []);
  // No space has a copy of its files, only of its guide.
  assert.deepEqual(problemsOf(shipped({}, { "lib/scene.mjs": "", "scene.bin": "x".repeat(2 * 1024 * 1024 + 1) })), []);
});

const without = (file) => {
  const files = plugin();
  delete files[file];
  return files;
};
// Insert a duplicate key at the top level, leaving all nested objects intact.
const twoVersions = shipped();
twoVersions[MANIFEST] = '{\n  "version": "0.9.0",' + twoVersions[MANIFEST].slice(1);

const MISTAKES = [
  ["no small file", without(MANIFEST), /^group-order has no \.instafy-pack\.json$/],
  ["a small file with a typing mistake", plugin({}, { [MANIFEST]: '{"schema": 1,}' }), /^\.instafy-pack\.json is not JSON: .*position/],
  ["a small file that is a list", plugin({}, { [MANIFEST]: "[]" }), /must be a JSON object/],
  ["a line nobody reads", plugin({ view: "app.html" }), /"view" is not a line it can have/],
  ["silence about what it changes", plugin({ writes: undefined }), /"writes" is missing/],
  ["a newer format", plugin({ schema: 2 }), /"schema" must be 1/],
  ["another plugin's name", plugin({ name: "notion" }), /"name" must be the folder's name, "group-order"/],
  ["a version of two numbers", plugin({ version: "1.0" }), /"version" must be three numbers/],
  ["a description without a full stop", plugin({ description: "Order together" }), /full stop at the end/],
  ["a link in the description", plugin({ description: "See https://shop.example." }), /"description" must be plain/],
  ["an em dash in the description", plugin({ description: "Order \u2014 together." }), /"description" must be plain/],
  ["a second line in the description", plugin({ description: "Order.\nTogether." }), /"description" must be plain/],
  ["a character that turns text around", plugin({ description: "Order \u202Etogether." }), /"description" must be plain/],
  ["a promise that nothing keeps", plugin({ writes: ["Safely fill the basket"] }), /must not say "Safely"; say only what/],
  ["a script that is not there", plugin({ entry: "other.mjs" }), /"entry" must be an \.mjs file of the plugin/],
  ["a script with ./ before it", plugin({ entry: "./order.mjs" }), /written without \.\//],
  ["a setting that is not a variable's name", plugin({ settings: ["shop key"] }), /"settings" must list/],
  ["the same setting twice", plugin({ settings: ["SHOP_API_KEY", "SHOP_API_KEY"] }), /"settings" must list at most 16 different names/],
  ["a setting its guide does not describe", plugin({}, { "SKILL.md": guide([]) }), /no row for SHOP_API_KEY in its settings table/],
  ["a settings table without its line of dashes", plugin({}, { "SKILL.md": guide(["SHOP_ID", "SHOP_API_KEY"]).replace("| --- | --- | --- | --- |\n", "") }), /a line of dashes/],
  ["a settings table with another header", plugin({}, { "SKILL.md": guide().replace("What it is", "Notes") }), /needs the header \| Name \| Sensitive \| What it is \|/],
  ["a settings table with a short row", plugin({}, { "SKILL.md": guide().replace(" The API key of your shop account. |", "") }), /in every row four cells/],
  ["a setting that is neither sensitive nor not", plugin({}, { "SKILL.md": guide().replace("| Yes |", "| Maybe |") }), /Yes or No in the second/],
  ["a setting only its guide knows", plugin({}, { "SKILL.md": guide(["SHOP_API_KEY", "SHOP_ID"]) }), /"settings" leaves out SHOP_ID/],
  ["a change that does not fit after \"it can\"", plugin({ writes: ["PDFs are uploaded."] }), /"writes" must list/],
  ["a disabled guide alongside the enabled one", plugin({}, { "SKILL.disabled.md": guide() }), /only SKILL\.md/],
  ["two guides that differ only by case", plugin({}, { "skill.md": guide() }), /only SKILL\.md/],
  ["a guide with a bad byte", plugin({}, { "SKILL.md": Buffer.concat([Buffer.from(guide()), Buffer.from([255, 10])]) }), /SKILL\.md must be UTF-8/],
  ["an invalid npm manifest", plugin({}, { "package.json": "{" }), /package\.json is not JSON/],
  ["a lock file with no object", plugin({}, { "package-lock.json": "null" }), /package-lock\.json must be a JSON object/],
  ["no guide", without("SKILL.md"), /^group-order has no SKILL\.md$/],
  ["a guide with another name", plugin({}, { "SKILL.md": guide().replace(NAME, "notion") }), /SKILL\.md must start with the line name: group-order$/],
  ["a guide with a name in quotes", plugin({}, { "SKILL.md": guide().replace(NAME, `"${NAME}"`) }), /SKILL\.md must start with the line name: group-order$/],
  ["a guide without a description", plugin({}, { "SKILL.md": guide().replace("description: Order food as a group.\n", "") }), /must start with a description/],
  ...["description: >-\n  Order food.", "description:  |\n  Order food.", "description: Order\n  food.", 'description: ""', "description:", "description: # later",
    "description: Order food.\nrouting_keywords:\n  - lunch"].map((line) =>
    [`a guide with a line that Octo does not read, ${JSON.stringify(line)}`, topped(line), /^SKILL\.md: Octo reads each line between the two --- by itself/]),
  ["packages without a lock file", plugin({}, { "package.json": '{"dependencies":{"a":"1.0.0"}}' }), /package-lock\.json must have the packages/],
  ["a lock file for other packages", plugin({}, {
    "package.json": '{"dependencies":{"a":"1.0.0"}}', "package-lock.json": '{"packages":{"":{"dependencies":{"b":"1.0.0"}}}}',
  }), /package-lock\.json must have the packages/],
  ["a guide with Windows line breaks", plugin({}, { "SKILL.md": guide().replaceAll("\n", "\r\n") }), /no Windows line breaks/],
  ["a guide without a last line break", plugin({}, { "SKILL.md": guide().trimEnd() }), /must end with a line break/],
  ["a guide that an import would change", plugin({}, { "SKILL.md": `${guide()}Works in Claude Code too.\n` }), /must not mention Claude Code/],
  ["a second place for the version", plugin({}, { "package.json": '{"version":"1.0.0"}' }), /package\.json must not say a version/],
  ["a third place for the version", plugin({}, { "package-lock.json": '{"packages":{"":{"version":"1.0.0"}}}' }), /package-lock\.json must not say this folder's version/],
  ["a folder that many projects ignore", plugin({}, { "lib/menu.mjs": "" }), /^lib\/menu\.mjs: many projects' \.gitignore names such a folder/],
  ["a file name with a space", plugin({}, { "my page.html": "" }), /my page\.html: a file's name may have only/],
  ["a file that a machine lists without a fingerprint", plugin({}, { "room.glb": "x".repeat(2 * 1024 * 1024 + 1) }), /^room\.glb: no file may be over 2 MB/],
  ["too many files", plugin({}, Object.fromEntries(Array.from({ length: 256 }, (_, index) => [`f${index}`, ""]))), /within 256 files and 8 MB/],
  ["too many bytes", plugin({}, Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`f${index}`, "x".repeat(1_700_000)]))), /within 256 files and 8 MB/],
  ["a path that is too long", plugin({}, { [`${"x".repeat(254)}.md`]: "" }), /, and with its folders at most 256 characters$/],
  ["a command of a plugin that people add", plugin({ bin: { order: "order.mjs" } }), /"bin" is only for a plugin that comes with the machine, which has "tree_sha256" too/],
  ["a second place for the script", shipped({ cli: { entry: "order.mjs" } }), /"cli" is not a line it can have/],
  // The installer refuses these in the image build.
  ["files that changed after the digest", { ...shipped(), "order.mjs": "// orders faster\n" }, /^content tree_sha256 [0-9a-f]{64} does not match .*; run the manifest script of its repository$/],
  ["a command that is the machine's own", shipped({ bin: { git: "order.mjs" }, activity: undefined }), /^bin "git" is not a command a pack may declare/],
  ["commands of nothing", shipped({ bin: null, activity: undefined }), /^bin must map command names to files in the pack$/],
  // The runtime leaves these out without a word.
  ["two versions, of which JavaScript sees one", twoVersions, /^\.instafy-pack\.json must be exactly what the manifest script of its repository writes$/],
  ["an activity label of nothing", shipped({ activity: { shop: {} } }), /^the runtime would drop its activity labels: /],
  ["a guide in another place", shipped({ skill: "guide.md" }, { "guide.md": "# Order" }), /^"skill" must be "SKILL\.md"$/],
  ["a Node.js version without >=", shipped({ engines: { node: "22" } }), /^"engines" must be like \{"node": ">=22"\}$/],
  ["a setting of the machine itself", shipped({ env: ["SHOP_*", "HOME"] }), /^"env" has "HOME"; it takes names like/],
  ["too many settings of the machine", shipped({ env: Array.from({ length: 33 }, (_, index) => `SHOP_${index}`) }), /^"env" must list at most 32 names$/],
  ["a guide too long for a space", shipped({}, { "SKILL.md": `${guide([])}${"x".repeat(12_000)}\n` }), /^SKILL\.md has \d+ bytes, and a space gets it only up to 11435$/],
];
for (const [name, files, expected] of MISTAKES) {
  test(`check names the mistake: ${name}`, () => {
    const problems = problemsOf(files);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], expected);
  });
}

const source = (file) => fs.readFileSync(path.join(import.meta.dirname, "../packages", file), "utf8");
const quoted = (text) => [...text.matchAll(/"([^"]+)"/gu)].map(([, name]) => name);

test("check refuses the settings that Instafy keeps for itself", () => {
  const list = (file, constant) => quoted(new RegExp(`${constant}: [^=]+= &?\\[([^\\]]*)\\];`, "u").exec(source(file))[1]);
  const [prefixes, names] = [.../fn safe_job_environment_key[\s\S]*?\n\}/u.exec(source("runtime-agent/src/isolated_tool_worker.rs"))[0].matchAll(/!\[([^\]]*)\]/gu)].map(([, text]) => quoted(text));
  const taken = [
    ...list("runtime-contracts/src/proxy_route.rs", "PROXY_ROUTE_ENV_KEYS"),
    ...list("runtime-agent/src/model_environment.rs", "INTERNAL_CREDENTIAL_ENV_KEYS"),
    /RESERVED_SECRET_NAME: &str = "([A-Z_]+)"/u.exec(source("runtime-controller/src/claude_material.rs"))[1],
    ...names, ...prefixes.map((prefix) => `${prefix}X`),
  ];
  assert.ok(taken.length > 80);
  for (const name of taken) {
    const problems = problemsOf(plugin({ settings: [name] }));
    assert.equal(problems.length, 1, name);
    assert.match(problems[0], /Instafy uses this name itself; choose another, like APP_|never asks for a password/u, name);
  }
});

test("check refuses what an import or a save leaves out", () => {
  const [imports, policy, secrets, sync] = ["runtime-agent/src/jobs/skills.rs", "git-service/src/policy.rs", "origin-http-server/src/publish_policy.rs", "origin-http-server/src/git.rs"].map(source);
  const largest = Number(/const MAX_LISTED_BLOB_BYTES: u64 = (\d+) \* 1024 \* 1024;/u.exec(source("origin-http-server/src/workspace_git.rs"))[1]) * 1024 * 1024;
  assert.deepEqual(problemsOf(plugin({}, { "room.glb": "x".repeat(largest) })), []);
  assert.equal(problemsOf(plugin({}, { "room.glb": "x".repeat(largest + 1) })).length, 1);
  const words = [...imports.matchAll(/lower_content\.contains\("([^"]+)"\)/gu)].map(([, word]) => word);
  assert.equal(words.length, 3);
  for (const word of words) assert.equal(problemsOf(plugin({}, { "SKILL.md": `${guide()}See ${word}\n` })).length, 1, word);
  assert.equal(Number(/const MAX_IMPORTED_SKILL_FILES: usize = (\d+);/u.exec(imports)[1]), MAX_PACK_FILES);
  assert.equal(Number(/const MAX_IMPORTED_SKILL_TOTAL_BYTES: usize = (\d+) \* 1024 \* 1024;/u.exec(imports)[1]) * 1024 * 1024, MAX_PACK_BYTES);
  const body = (text, name) => new RegExp(`fn ${name}\\([\\s\\S]*?\\n\\}`, "u").exec(text)[0];
  const folders = quoted(/REPO_POLICY_DENY_PATTERNS: &\[&str\] = &\[([^\]]*)\];/u.exec(policy)[1]).filter((name) => !name.includes("/"));
  const names = quoted(body(sync, "is_dependency_churn_path") + body(sync, "is_repo_hygiene_blocked_path")).filter((name) => name !== "/");
  const files = [...body(secrets, "is_secret_path").matchAll(/(ends_with\()?"([^"/]+)"/gu)].map(([, end, name]) => (end ? `shop${name}` : name));
  const allowed = files.filter((name) => name.startsWith(".env."));
  assert.deepEqual([folders.length > 12, names, allowed.length, files.length], [true, ["node_modules", ".pnpm-store", "tmp"], 3, 13]);
  const refused = [...folders.map((name) => `${name}/page.js`), ...[...names, ".bind", "TMP"].flatMap((name) => [name, `${name}/page.js`]), ...files, "shop/.env.local", "ID_RSA.pub"];
  for (const file of refused.filter((name) => !allowed.includes(name))) {
    assert.deepEqual(problemsOf(plugin({}, { [file]: "" })), [`${file}: a space never saves a file or folder with this name`]);
  }
  for (const file of allowed) assert.deepEqual(problemsOf(plugin({}, { [file]: "" })), [], file);
});

test("check has the names and limits of the runtime", () => {
  const [packs, files] = ["skill_packs.rs", "jobs/runtime_pack_files.rs"].map((file) => source(`runtime-agent/src/${file}`));
  const names = (constant) => quoted(new RegExp(`const ${constant}: &\\[&str\\] =\\s*&\\[([^\\]]*)\\];`, "u").exec(packs)[1]);
  assert.deepEqual(RESERVED_SETTING_PREFIXES, names("RESERVED_SETTING_PREFIXES"));
  assert.deepEqual(PACK_SETTING_NAMESPACES, names("PACK_SETTING_NAMESPACES"));
  const number = (text, pattern) => Number(pattern.exec(text)[1].replaceAll("_", ""));
  assert.equal(number(packs, /const MAX_SETTING_PATTERNS: usize = ([\d_]+);/u), 32);
  assert.equal(number(packs, /&& path\.len\(\) <= ([\d_]+)\n/u), 256);
  assert.equal(number(files, /const MAX_SPACE_SKILL_BYTES: usize = ([\d_]+);/u), 12_000);
  assert.equal(number(files, /written\.len\(\) - skill\.len\(\) <= ([\d_]+),/u), 512, "the runtime's note without commands");
});

test("a machine passes a plugin only settings that nothing else uses", () => {
  for (const name of ["SHOP_DEBUG", "SHOP_*", "UW_*", "INSTAFY_LOOKUP_*", "INSTAFY_LOOKUP_URL"]) assert.ok(isMachineSetting(name), name);
  for (const name of ["", "*", "shop_debug", "SHOP*", "S_*", "SHOP_*_*", "PATH", "NODE_OPTIONS", "SPACE_*", "INSTAFY_*", "INSTAFY_TOKEN", "X".repeat(65), 7]) {
    assert.ok(!isMachineSetting(name), String(name));
  }
});

test("the sample guide in docs/Plugins.md passes the check", () => {
  const page = fs.readFileSync(path.join(import.meta.dirname, "../docs/Plugins.md"), "utf8");
  const sample = /^ {3}```markdown\n([\s\S]*?)^ {3}```$/mu.exec(page)[1].replace(/^ {3}/gmu, "");
  assert.deepEqual(problemsOf(plugin({ settings: ["FOODSHOP_API_KEY"] }, { "SKILL.md": sample })), []);
});

test("the sample plugin in Octo's own guide passes the check", () => {
  const page = fs.readFileSync(path.join(import.meta.dirname, "../packages/runtime-agent/assets/instafy/.agents/skills/instafy-skill-import-compat/SKILL.md"), "utf8");
  const [sample, small] = ["markdown", "json"].map((kind) => new RegExp(`^\`\`\`${kind}\\n([\\s\\S]*?)^\`\`\`$`, "mu").exec(page)[1]);
  const { name, entry } = JSON.parse(small);
  assert.deepEqual(checkPlugin(asBytes({ "SKILL.md": sample, [MANIFEST]: small, [entry]: "" }), name).problems, []);
});

test("check refuses the settings that the key card refuses", () => {
  // The machine (card_text.rs) and Studio (packCardText.ts) read the same examples.
  const { names } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../packages/runtime-agent/src/jobs/card_text_fixtures.json"), "utf8"));
  assert.ok(names.length > 5);
  for (const { name, refusedClass } of names) {
    const expected = refusedClass ? [`${name.toUpperCase()}: Instafy never asks for a password, a PIN, a card number, a recovery phrase or a Claude sign-in`] : [];
    assert.deepEqual(problemsOf(plugin({ settings: [name.toUpperCase()] })), expected, name);
  }
});

/// A repository on disk in place of GitHub.
function repository(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-plugins-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", directory, "-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--quiet", "--initial-branch=main", "--object-format=sha1");
  const commit = (files, folder = PLACE.path) => {
    fs.rmSync(path.join(directory, folder), { recursive: true, force: true });
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(directory, folder, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    git("add", "--all");
    git("commit", "--quiet", "--message", "change");
    return git("rev-parse", "HEAD");
  };
  return { directory, git, commit, options: { cloneUrl: () => directory } };
}

const PLUGIN_LIST = "packages/frontend/src/plugins/pluginList.json";
/// Runs the script as a command. Returns its exit code and what it printed.
function run(args, { root = path.join(import.meta.dirname, ".."), env = {} } = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(root, "scripts", "plugins.mjs"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  return [status, stdout + stderr];
}

/// The script in a checkout of its own, with an empty list and `pins`. It takes `directory` for GitHub's
/// repository and the files in `page` for its release page.
function checkout(t, directory, pins = { schema: 1, packs: [] }) {
  const page = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-plugins-test-"));
  t.after(() => fs.rmSync(page, { recursive: true, force: true }));
  // Through a link, as some people reach their checkout.
  const root = path.join(page, "checkout");
  fs.mkdirSync(path.join(page, "disk"));
  fs.symlinkSync("disk", root);
  const [list, pin] = [PLUGIN_LIST, path.relative(path.join(import.meta.dirname, ".."), DEFAULT_PIN)].map((file) => path.join(root, file));
  for (const folder of [path.dirname(list), path.dirname(pin), path.join(root, "scripts")]) fs.mkdirSync(folder, { recursive: true });
  for (const script of ["plugins.mjs", "install-skill-packs.mjs"]) fs.copyFileSync(path.join(import.meta.dirname, script), path.join(root, "scripts", script));
  fs.writeFileSync(list, JSON.stringify(EMPTY));
  fs.writeFileSync(path.join(path.dirname(list), "pluginFiles.json"), "{}");
  fs.writeFileSync(pin, JSON.stringify(pins));
  const standIn = path.join(page, "fetch.mjs");
  fs.writeFileSync(standIn, `import fs from "node:fs";
globalThis.fetch = async (url) => {
  const file = new URL(url.split("/").at(-1), import.meta.url);
  return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response(null, { status: 404 });
};
`);
  const env = {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${directory}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${PLACE.repo}.git`,
    NODE_OPTIONS: `--import=${pathToFileURL(standIn)}`,
  };
  return { page, list, pin, command: (...args) => run(args, { root, env }) };
}

const EMPTY = { schema: 1, plugins: {} };
/// The fingerprint Git and a space's file listing give these bytes.
const fingerprint = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
const fingerprints = (files) => Object.fromEntries(Object.entries(files).map(([file, text]) => [file, fingerprint(text)]));

test("update copies the plugin's own words from the newest commit that changed it", (t) => {
  const { commit, options } = repository(t);
  commit({ ...without(MANIFEST), "order.mjs": "// an older one\n" });
  const first = commit(plugin());
  commit({ "README.md": "Packs" }, "docs");

  const { list, row, newSettings, newWrites } = updatePlugin(EMPTY, NAME, PLACE, options);
  const { schema: _schema, name: _name, ...words } = SMALL_FILE;
  // The commit before had no small file, so no list ever had it. A space can still have its files.
  assert.deepEqual(row, { ...PLACE, commit: first, ...words, files: fingerprints(plugin()), older: { "order.mjs": [fingerprint("// an older one\n")] }, earlier: [] });
  assert.deepEqual([newSettings, newWrites], [["SHOP_API_KEY"], ["Fill the shop's basket"]]);
  assert.deepEqual(verifyList(list, options), { problems: [], newer: { [NAME]: 0 } });

  const settings = ["SHOP_API_KEY", "SHOP_ID"];
  const second = commit(plugin({ version: "1.1.0", settings }));
  assert.deepEqual(verifyList(list, options), { problems: [], newer: { [NAME]: 1 } });
  const next = updatePlugin(list, NAME, {}, options);
  assert.deepEqual([next.row.commit, next.row.earlier], [second, [first]]);
  assert.deepEqual([next.newSettings, next.newWrites], [["SHOP_ID"], []]);
  assert.deepEqual(verifyList(next.list, options).problems, []);
});

test("the row has the fingerprint of every file in the listed version and in all before it", (t) => {
  const { commit, options } = repository(t);
  const [one, two, three] = [
    plugin({}, { "order.mjs": "// one\n", "src/menu.mjs": "// menu\n" }),
    plugin({ version: "1.1.0" }, { "order.mjs": "// two\n" }),
    plugin({ version: "1.2.0" }, { "order.mjs": "// one\n" }),
  ];
  for (const files of [one, two, three]) commit(files);
  const { row } = updatePlugin(EMPTY, NAME, PLACE, options);
  assert.deepEqual(row.files, fingerprints(three));
  // The newest first, none twice, and none that the listed version has in the same place.
  assert.deepEqual(row.older, {
    [MANIFEST]: [fingerprint(two[MANIFEST]), fingerprint(one[MANIFEST])],
    "order.mjs": [fingerprint(two["order.mjs"])],
    "src/menu.mjs": [fingerprint(one["src/menu.mjs"])],
  });
});

test("update refuses an address that makes an import change the guide", (t) => {
  const { commit, options } = repository(t);
  const place = { ...PLACE, path: `claude/${NAME}` };
  commit(plugin(), place.path);
  assert.throws(() => updatePlugin(EMPTY, NAME, place, options), /has the word "claude" in it/);
  // In the plugin's own name `check` finds it before the merge.
  const files = plugin({ name: "claude-order" }, { "SKILL.md": guide().replace(NAME, "claude-order") });
  const { problems } = checkPlugin(new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)])), "claude-order");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /has the word "claude" in it/);
});

test("update refuses a repository inside the plugin, because no copy would have it", (t) => {
  const { directory, git, commit, options } = repository(t);
  commit(plugin());
  const inner = path.join(directory, PLACE.path, "vendor");
  git("clone", "--quiet", directory, inner);
  git("add", "--all");
  git("commit", "--quiet", "--message", "vendor");
  assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /vendor is a repository of its own \(a submodule\), and an import would leave it out/);
});

test("update refuses changed files under a version that was already used", (t) => {
  const { commit, options } = repository(t);
  commit(plugin());
  commit(plugin({}, { "order.mjs": "// orders faster\n" }));
  assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /said version 1\.0\.0; raise the version above that/);
  commit(plugin({ version: "1.0.9" }));
  assert.equal(updatePlugin(EMPTY, NAME, PLACE, options).row.version, "1.0.9");
  commit(plugin({ version: "1.0.10" }));
  assert.equal(updatePlugin(EMPTY, NAME, PLACE, options).row.version, "1.0.10");
  // Back to the old files. Neither the old number nor one just above it may come twice.
  for (const version of ["1.0.0", "1.0.1"]) {
    commit(plugin({ version }));
    assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /said version 1\.0\.10; raise the version above that/);
  }
  commit(plugin({ version: "1.1.0" }));
  assert.equal(updatePlugin(EMPTY, NAME, PLACE, options).row.version, "1.1.0");
});

test("update refuses to drop a setting that people may have saved a value under, also when going back", (t) => {
  const { commit, options } = repository(t);
  commit(plugin());
  commit(plugin({ version: "2.0.0", settings: ["SHOP_API_KEY", "SHOP_ID"] }));
  commit(plugin({ version: "2.0.1" }));
  assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /version 2\.0\.0 asked for SHOP_ID; keep it in "settings" and in the guide's table/);
  commit(plugin({ version: "2.0.2", settings: ["SHOP_API_KEY", "SHOP_ID"] }));
  assert.equal(updatePlugin(EMPTY, NAME, PLACE, options).row.version, "2.0.2");
});

test("a merged branch counts once, whatever its own commits said", (t) => {
  const { git, commit, options } = repository(t);
  const first = commit(plugin());
  const { list } = updatePlugin(EMPTY, NAME, PLACE, options);
  git("switch", "--quiet", "--create", "faster");
  commit(plugin({}, { "order.mjs": "// half done\n" }));
  commit(plugin({ version: "1.1.0" }, { "order.mjs": "// orders faster\n" }));
  git("switch", "--quiet", "main");
  commit({ "README.md": "Packs" }, "docs");
  git("merge", "--quiet", "--no-ff", "--message", "merge", "faster");

  assert.deepEqual(verifyList(list, options), { problems: [], newer: { [NAME]: 1 } });
  const next = updatePlugin(list, NAME, {}, options);
  assert.deepEqual([next.row.commit, next.row.version, next.row.earlier], [git("rev-parse", "HEAD"), "1.1.0", [first]]);
  assert.deepEqual(verifyList(next.list, options).problems, []);
});

test("a file is checked even when the repository keeps it out of archives", (t) => {
  const { commit, options } = repository(t);
  commit(plugin({}, { ".gitattributes": "dist export-ignore\n", "dist/page.js": "" }));
  assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /dist\/page\.js: a space never saves/);
});

test("update lists only a folder of its own on the main branch of our own repositories", (t) => {
  const { git, commit, options } = repository(t);
  const listed = commit(plugin());
  git("switch", "--quiet", "--create", "draft");
  commit(plugin({ version: "2.0.0" }));
  const { row, list } = updatePlugin(EMPTY, NAME, PLACE, options);
  assert.equal(row.commit, listed);

  assert.throws(() => updatePlugin(EMPTY, NAME, {}, options), /say where it is with --repo and --path/);
  assert.throws(() => updatePlugin(EMPTY, NAME, { ...PLACE, repo: "someone/skills" }, options), /only plugins from instafy-dev/);
  assert.throws(() => updatePlugin(EMPTY, NAME, { ...PLACE, path: "packs/notion" }, options), /not the path of a folder called group-order/);
  assert.throws(() => updatePlugin(EMPTY, NAME, { ...PLACE, path: `../${NAME}` }, options), /not the path of a folder called group-order/);
  assert.throws(() => updatePlugin(EMPTY, NAME, { ...PLACE, path: `packs/${NAME}` }, options), /has no packs\/group-order on its main branch$/);

  assert.throws(() => updatePlugin(list, NAME, { path: `packs/${NAME}` }, options), /is listed from .* and has to stay there/);
  assert.throws(() => updatePlugin(list, NAME, {}, { cloneUrl: () => "/no/such/repository" }), /^Error: git clone failed: /);
});

test("Connect can use every folder accepted by the list as a literal GitHub path", () => {
  const options = { cloneUrl: () => assert.fail("reject the path before cloning") };
  for (const prefix of ["team tools", "team#1", "team?tools", "team\\tools", "café"]) {
    const place = { ...PLACE, path: `${prefix}/${NAME}` };
    assert.throws(() => updatePlugin(EMPTY, NAME, place, options), /unchanged in a GitHub URL/);
    const result = verifyList({ schema: 1, plugins: { [NAME]: place } }, options);
    assert.match(result.problems.join(" "), /unchanged in a GitHub URL/);
  }
});

test("verify refuses an empty catalog or arrays in place of its two maps", (t) => {
  const { directory } = repository(t);
  const { list, command } = checkout(t, directory);
  const history = path.join(path.dirname(list), "pluginFiles.json");
  assert.deepEqual(command("verify"), [1, "The plugin list is empty.\n"]);
  fs.writeFileSync(list, JSON.stringify({ schema: 1, plugins: [] }));
  assert.match(command("verify").join(" "), /must be JSON objects/);
  fs.writeFileSync(list, JSON.stringify(EMPTY));
  fs.writeFileSync(history, "[]");
  assert.match(command("verify").join(" "), /must be JSON objects/);
});

test("verify finds every row that somebody changed by hand", (t) => {
  const { git, commit, options } = repository(t);
  commit(plugin());
  const { list, row } = updatePlugin(EMPTY, NAME, PLACE, options);
  git("switch", "--quiet", "--create", "draft");
  const draft = commit(plugin({ version: "2.0.0" }));
  const problems = (change) => verifyList({ ...list, plugins: { [NAME]: { ...row, ...change } } }, options).problems.join("\n");

  for (const change of [
    { writes: [] }, { earlier: [draft] }, { reviewed: true }, { older: { "order.mjs": [fingerprint("// mine\n")] } },
  ]) {
    assert.match(problems(change), /^group-order: the row is not what the plugin says at /);
  }
  assert.match(problems({ commit: draft }), /^group-order: [0-9a-f]{40} is not a commit on the main branch/);
  assert.match(problems({ repo: "someone/skills" }), /only plugins from instafy-dev/);
  assert.match(problems({ path: `../${NAME}` }), /not the path of a folder called group-order/);
  assert.match(verifyList({ plugins: [] }, options).problems.join("\n"), /must be \{schema: 1/);
});

/// The pins with only this plugin's place, as somebody writes them who ships it for the first time.
const PINS = { schema: 1, packs: [{ name: NAME, ...PLACE }] };
/// A repository, and in place of GitHub's release page an archive of each tag.
function releases(t) {
  const { directory, git, commit, options } = repository(t);
  const archives = new Map();
  const release = (version, from = "HEAD") => {
    const tag = `v${version}`;
    git("tag", tag, from);
    const archive = execFileSync("git", ["-C", directory, "archive", "--format=tar.gz", tag, "--", PLACE.path]);
    archives.set(`https://github.com/${PLACE.repo}/releases/download/${tag}/${NAME}-${tag}.tar.gz`, archive);
  };
  return { directory, git, commit, release, archives, options: { ...options, download: async (url) => archives.get(url) } };
}

test("update moves the pin of a plugin that comes with the machine to its newest release", async (t) => {
  const { git, commit, release, archives, options } = releases(t);
  const first = commit(shipped({ settings: undefined, writes: undefined, version: "0.9.0" }));
  await assert.rejects(updatePin(PINS, NAME, options), /has no release of group-order/);
  release("0.9.0");
  const second = commit(shipped());
  release("1.0.0");
  release("7.0.0", first); // of another plugin in this repository

  const { list, row, unreleased, leftOut } = await updatePin(PINS, NAME, options);
  const url = `https://github.com/${PLACE.repo}/releases/download/v1.0.0/${NAME}-v1.0.0.tar.gz`;
  assert.deepEqual(row, {
    name: NAME, repo: PLACE.repo, version: "1.0.0", tag: "v1.0.0", commit: second, path: PLACE.path, url,
    sha256: createHash("sha256").update(archives.get(url)).digest("hex"), tree_sha256: JSON.parse(shipped()[MANIFEST]).tree_sha256, license: "MIT",
  });
  assert.deepEqual([unreleased, leftOut], [null, undefined]);
  // The file keeps its form, so an update shows only what changed.
  const pins = fs.readFileSync(DEFAULT_PIN, "utf8");
  assert.equal(`${JSON.stringify(JSON.parse(pins), null, 2)}\n`, pins);
  assert.deepEqual(Object.keys(row), Object.keys(JSON.parse(pins).packs[0]));

  // Changes may collect on main under one version until its release.
  commit(shipped({ version: "1.1.0" }, { "order.mjs": "// half done\n" }));
  const third = commit(shipped({ version: "1.1.0", writes: ["Fill the shop's basket"] }));
  const waiting = await updatePin(list, NAME, options);
  assert.deepEqual([waiting.row.commit, waiting.unreleased], [second, "1.1.0"]);
  release("1.1.0");
  const next = await updatePin(list, NAME, options);
  assert.deepEqual([next.old.commit, next.row.commit, next.newWrites, next.unreleased], [second, third, ["Fill the shop's basket"], null]);

  // A tag that is not on main is nobody's release.
  git("switch", "--quiet", "--create", "draft");
  commit(shipped({ version: "2.0.0" }));
  release("2.0.0");
  assert.equal((await updatePin(list, NAME, options)).row.version, "1.1.0");
});

test("update of a pin leaves the others alone, and names a tag whose small file says another version", async (t) => {
  const { commit, release, options } = releases(t);
  const other = { name: "group-trip", ...PLACE, path: "packs/travel/.agents/skills/group-trip" };
  for (const version of ["1.0.9", "1.0.10"]) {
    commit(shipped({ version }));
    release(version);
  }
  const { list, leftOut } = await updatePin({ schema: 1, packs: [other, ...PINS.packs] }, NAME, options);
  assert.deepEqual([list.packs[0], list.packs[1].version, leftOut], [other, "1.0.10", undefined]);
  // Of another plugin here: this folder is as it was.
  release("1.0.11");
  assert.equal((await updatePin(list, NAME, options)).leftOut, undefined);
  commit(shipped({ version: "1.0.10" }, { "order.mjs": "// orders faster\n" }));
  release("0.9.0");
  assert.equal((await updatePin(list, NAME, options)).leftOut, undefined);
  release("1.1.0");
  const next = await updatePin(list, NAME, options);
  assert.deepEqual([next.row, next.leftOut], [list.packs[1], { tag: "v1.1.0", version: "1.0.10" }]);
});

test("update names the tag that main waits for when it is on a commit from before", async (t) => {
  const { commit, release, options } = releases(t);
  const first = commit(shipped());
  release("1.0.0");
  commit(shipped({ version: "1.1.0" }));
  release("1.1.0", first);
  const { row, leftOut, unreleased } = await updatePin(PINS, NAME, options);
  assert.deepEqual([row.version, leftOut, unreleased], ["1.0.0", { tag: "v1.1.0", version: "1.0.0" }, "1.1.0"]);
});

test("update never moves a pin back or to other files under the pinned version", async (t) => {
  const { git, commit, release, options } = releases(t);
  commit(shipped());
  release("1.0.0");
  commit(shipped({ version: "1.1.0" }));
  release("1.1.0");
  const { list } = await updatePin(PINS, NAME, options);
  git("tag", "--delete", "v1.1.0");
  await assert.rejects(updatePin(list, NAME, options), /its files changed since [0-9a-f]{12} said version 1\.1\.0; raise the version above that/);
  commit(shipped({ version: "1.1.0" }, { "order.mjs": "// orders faster\n" }));
  release("1.1.0");
  await assert.rejects(updatePin(list, NAME, options), /its files changed since [0-9a-f]{12} said version 1\.1\.0; raise the version above that/);
});

test("update refuses a release that is not what its tag says", async (t) => {
  const { directory, commit, release, archives, options } = releases(t);
  commit(shipped());
  release("1.0.0");
  const [url] = archives.keys();
  commit(shipped({ version: "1.1.0" }));
  release("1.1.0");
  const right = archives.get([...archives.keys()][1]);
  archives.set([...archives.keys()][1], archives.get(url));
  await assert.rejects(updatePin(PINS, NAME, options), /archive was made from commit/);
  archives.set([...archives.keys()][1], right);
  assert.equal((await updatePin(PINS, NAME, options)).row.version, "1.1.0");
  commit(shipped({ version: "1.2.0", engines: { node: "22" } }));
  release("1.2.0");
  await assert.rejects(updatePin(PINS, NAME, options), /its files at v1\.2\.0 do not pass the check\n  - "engines" must be like/);
  // The content hash covers every file but the small one.
  commit(shipped({ version: "1.3.0" }));
  fs.writeFileSync(path.join(directory, ".git/info/attributes"), `${MANIFEST} text eol=crlf\n`);
  release("1.3.0");
  await assert.rejects(updatePin(PINS, NAME, options), /group-order-v1\.3\.0\.tar\.gz does not have the files of its tag$/);
});

test("a plugin is either in the list or pinned", (t) => {
  const { commit, options } = repository(t);
  commit(shipped());
  assert.throws(() => updatePlugin(EMPTY, NAME, PLACE, options), /comes with the machine, as its "tree_sha256" says/);
  const pinned = JSON.parse(fs.readFileSync(DEFAULT_PIN, "utf8")).packs.map((pack) => pack.name);
  assert.match(run(["update", pinned[0], "--repo", PLACE.repo])[1], /comes with the machine; its pin in skill-packs\.json says where it is/);
  const { plugins } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", PLUGIN_LIST), "utf8"));
  assert.deepEqual(Object.keys(plugins).filter((listed) => pinned.includes(listed)), []);
});

test("check says in a checkout what update would refuse after the merge", (t) => {
  const { directory, git, commit } = repository(t);
  const folder = path.join(directory, PLACE.path);
  const asOnMain = () => git("update-ref", "refs/remotes/origin/main", "HEAD");
  const write = (files) => Object.entries(files).forEach(([file, text]) => fs.writeFileSync(path.join(folder, file), text));
  commit({ "README.md": "Packs" }, "docs");
  commit(plugin());
  assert.match(run(["check", folder]).join(" "), /^0 ok, but not compared with origin\/main: git rev-list failed: .*origin\/main/, "a checkout of one branch");
  git("update-ref", "refs/remotes/origin/main", "HEAD~");
  assert.deepEqual(run(["check", folder]), [0, "ok\n"], "a new plugin");
  asOnMain();
  fs.writeFileSync(path.join(folder, ".DS_Store"), "");
  assert.deepEqual(run(["check", folder]), [0, "ok\n"], "the files that are on main");
  write({ "order.mjs": "// orders faster\n" });
  assert.match(run(["check", folder]).join(" "), /^1 its files changed since [0-9a-f]{12} said version 1\.0\.0; raise the version above that\n$/);
  write(plugin({ version: "1.1.0", settings: ["SHOP_TOKEN"] }));
  assert.match(run(["check", folder]).join(" "), /^1 version 1\.0\.0 asked for SHOP_API_KEY; keep it/);
  write(plugin({ version: "1.1.0" }));
  assert.deepEqual(run(["check", folder]), [0, "ok\n"]);
});

test("check compares a plugin that comes with the machine only with its releases", (t) => {
  const { directory, git, commit } = repository(t);
  const folder = path.join(directory, PLACE.path);
  const first = commit(shipped());
  commit(shipped({ version: "1.1.0" }));
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.deepEqual(run(["check", folder]), [0, "ok, but not compared with origin/main: this checkout has no tag of a release (git fetch --tags gets them)\n"]);
  git("tag", "v1.0.0", first);
  commit(shipped({ version: "1.1.0" }, { "order.mjs": "// one more change\n" }));
  assert.deepEqual(run(["check", folder]), [0, "ok\n"]);
  commit(shipped({}, { "order.mjs": "// one more change\n" }));
  assert.match(run(["check", folder]).join(" "), /^1 its files changed since v1\.0\.0 said version 1\.0\.0; raise the version above that\n$/);
});

test("the command checks a folder on disk and says what it can do", (t) => {
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-plugins-test-")), NAME);
  t.after(() => fs.rmSync(path.dirname(folder), { recursive: true, force: true }));
  assert.deepEqual(run(["check", folder]), [1, `${folder} is not a folder\n`]);
  fs.mkdirSync(folder);
  const write = (files) => Object.entries(files).forEach(([file, text]) => fs.writeFileSync(path.join(folder, file), text));
  write(plugin());
  assert.deepEqual(run(["check", folder]), [0, "ok\n"]);
  // What npm, Git and the Finder leave there when somebody tries the plugin.
  for (const left of ["node_modules/.bin", ".git/objects"]) fs.mkdirSync(path.join(folder, left), { recursive: true });
  fs.symlinkSync("../shop/cli.js", path.join(folder, "node_modules", ".bin", "shop"));
  write({ ".git/a file": "", ".DS_Store": "" });
  assert.deepEqual(run(["check", folder]), [0, "ok\n"]);
  write(plugin({ version: "1" }));
  assert.deepEqual(run(["check", folder]), [1, '"version" must be three numbers, like 1.4.0\n']);
  for (const args of [["publish"], ["check"], ["update", NAME, "--repo"]]) {
    assert.equal(run(args)[0], 1);
    assert.match(run(args)[1], /^Usage: /);
  }
});

test("check leaves out what Git ignores and names what Git does not have", (t) => {
  const { directory, git, commit } = repository(t);
  const folder = path.join(directory, PLACE.path);
  commit(plugin({}, { ".gitignore": "*.log\nlib/\n" }));
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  fs.mkdirSync(path.join(folder, "lib"));
  for (const file of ["run 1.log", "lib/menu.mjs"]) fs.writeFileSync(path.join(folder, file), "");
  assert.deepEqual(run(["check", folder]), [0, "ok\nnot in Git: lib/, run 1.log\n"], "the files that are on main");
  fs.writeFileSync(path.join(folder, "basket.mjs"), "");
  fs.writeFileSync(path.join(folder, MANIFEST), plugin({ version: "1.1.0" })[MANIFEST]);
  assert.deepEqual(run(["check", folder]), [0, "ok\nnot in Git: lib/, run 1.log, basket.mjs\n"]);
  // A manifest script may have counted such a file, so it is named next to a mistake too.
  fs.writeFileSync(path.join(folder, MANIFEST), plugin({ version: "1" })[MANIFEST]);
  assert.deepEqual(run(["check", folder]), [1, '"version" must be three numbers, like 1.4.0\nnot in Git: lib/, run 1.log, basket.mjs\n']);
});

test("update and verify as commands read GitHub, write the list and say what is new", (t) => {
  const { directory, git, commit } = repository(t);
  const { list: file, command } = checkout(t, directory);

  const first = commit(plugin());
  assert.deepEqual(command("update", NAME, "--repo", PLACE.repo, "--path", `${PLACE.path}/`),
    [0, `${NAME} 1.0.0\n  now asks for SHOP_API_KEY\n  can now change: Fill the shop's basket\n`]);
  const card = JSON.parse(fs.readFileSync(file, "utf8")).plugins[NAME];
  assert.equal(card.commit, first);
  assert.equal("files" in card || "older" in card, false);
  const history = path.join(path.dirname(file), "pluginFiles.json");
  const original = fs.readFileSync(history, "utf8");
  const row = JSON.parse(original)[NAME];
  assert.deepEqual(row.files, fingerprints(plugin()));
  for (const invalid of [null, { ...row, commit: first }]) {
    fs.writeFileSync(history, JSON.stringify({ [NAME]: invalid }));
    assert.match(command("verify").join(" "), /keep files and older only in pluginFiles.json/);
  }
  const cards = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, cards.replace('"repo":', '"older": {}, "repo":'));
  fs.writeFileSync(history, original);
  assert.match(command("verify").join(" "), /keep files and older only in pluginFiles.json/);
  fs.writeFileSync(file, cards);
  fs.writeFileSync(history, "{}");
  assert.match(command("verify").join(" "), /must name the same plugins/);
  fs.writeFileSync(history, original.replace(fingerprint(plugin()["order.mjs"]), "edited"));
  assert.match(command("verify").join(" "), /the row is not what the plugin says/);
  fs.writeFileSync(history, original);
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0 is the newest version on main.\n`]);
  const second = commit(plugin({ version: "1.1.0" }));
  assert.deepEqual(command("verify"), [0, `${NAME}: ok, 1 newer commit to list\n`]);
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0 -> 1.1.0\n  https://github.com/${PLACE.repo}/compare/${first}...${second}\n`]);
  assert.deepEqual(command("verify"), [0, `${NAME}: ok\n`]);

  const listed = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, listed.replace("Collect", "Buy"));
  assert.match(command("verify").join(" "), /^1 group-order: the row is not what the plugin says at /);
  git("rm", "--quiet", "-r", PLACE.path);
  git("commit", "--quiet", "--message", "moved");
  assert.match(command("update", NAME).join(" "), /^1 .* on its main branch; a listed plugin's folder cannot move\n$/);
});

test("update as a command moves a pin, and says what it left out and what still waits", (t) => {
  const { directory, git, commit, release, archives } = releases(t);
  const { page, pin, command } = checkout(t, directory, PINS);
  const publish = (version) => {
    release(version);
    for (const [url, archive] of archives) fs.writeFileSync(path.join(page, path.basename(url)), archive);
  };
  const first = commit(shipped());
  assert.match(command("update", NAME).join(" "), /^1 instafy-dev\/skills has no release of group-order: a tag on main like v1\.4\.0/);
  git("tag", "v1.0.0");
  assert.match(command("update", NAME).join(" "), /^1 https:.*\/v1\.0\.0\/group-order-v1\.0\.0\.tar\.gz answered 404; the release needs this archive\n$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pin, "utf8")), PINS);
  git("tag", "--delete", "v1.0.0");
  publish("1.0.0");
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0\n`]);
  assert.equal(JSON.parse(fs.readFileSync(pin, "utf8")).packs[0].commit, first);

  commit(shipped({}, { "order.mjs": "// orders faster\n" }));
  publish("1.1.0");
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0 is the newest release.\n  v1.1.0 was left out, because its small file says 1.0.0\n`]);
  const next = commit(shipped({ version: "1.2.0", writes: ["Fill the shop's basket"] }));
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0 is the newest release.\n  v1.1.0 was left out, because its small file says 1.0.0\n  main says 1.2.0, which has no release yet; that needs the tag v1.2.0 on main\n`]);
  publish("1.2.0");
  assert.deepEqual(command("update", NAME), [0, `${NAME} 1.0.0 -> 1.2.0\n  can now change: Fill the shop's basket\n  https://github.com/${PLACE.repo}/compare/${first}...${next}\n`]);
});
