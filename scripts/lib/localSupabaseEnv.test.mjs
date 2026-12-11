import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  parseShellEnv,
  primeProcessEnvFromLocalSupabase,
  readLocalSupabaseStatusEnv,
  resolveLocalSupabaseAnonKey,
  resolveLocalSupabaseApiUrl,
  resolveLocalSupabaseDbUrl,
  resolveLocalSupabaseServiceRoleKey,
} from "./localSupabaseEnv.mjs";

const browserServiceRoleAlias = [
  "VITE",
  "SUPABASE",
  "SERVICE",
  "ROLE",
  "KEY",
].join("_");

function withFakePnpm(scriptBody, fn) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-local-supabase-env-"));
  const pnpmPath = path.join(binDir, "pnpm");
  fs.writeFileSync(
    pnpmPath,
    `#!/bin/sh
${scriptBody}
`,
    { encoding: "utf-8", mode: 0o755 },
  );
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}:${originalPath}`;
  try {
    return fn();
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

test("parseShellEnv handles comments and quoted values", () => {
  const env = parseShellEnv(`
# comment
API_URL="http://127.0.0.1:54321"
DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
SERVICE_ROLE_KEY='service-role'
`);

  assert.equal(env.API_URL, "http://127.0.0.1:54321");
  assert.equal(env.DB_URL, "postgresql://postgres:postgres@127.0.0.1:54322/postgres");
  assert.equal(env.SERVICE_ROLE_KEY, "service-role");
});

test("readLocalSupabaseStatusEnv returns parsed env when pnpm succeeds", () =>
  withFakePnpm(
    `printf 'API_URL="http://127.0.0.1:54321"\\nSERVICE_ROLE_KEY=service-role\\nDB_URL=db-url\\n'`,
    () => {
      const env = readLocalSupabaseStatusEnv({ cwd: process.cwd(), required: true });
      assert.equal(env.API_URL, "http://127.0.0.1:54321");
      assert.equal(env.SERVICE_ROLE_KEY, "service-role");
      assert.equal(env.DB_URL, "db-url");
    },
  ));

test("readLocalSupabaseStatusEnv returns null when optional and pnpm fails", () =>
  withFakePnpm(`echo "boom" >&2\nexit 1`, () => {
    assert.equal(
      readLocalSupabaseStatusEnv({ cwd: process.cwd(), required: false }),
      null,
    );
  }));

test("readLocalSupabaseStatusEnv throws when required and pnpm fails", () =>
  withFakePnpm(`echo "boom" >&2\nexit 1`, () => {
    assert.throws(
      () => readLocalSupabaseStatusEnv({ cwd: process.cwd(), required: true }),
      /pnpm supabase:up/,
    );
  }));

test("readLocalSupabaseStatusEnv bounds a hung local CLI", () =>
  withFakePnpm(`exec sleep 2`, () => {
    assert.equal(
      readLocalSupabaseStatusEnv({
        cwd: process.cwd(),
        required: false,
        timeoutMs: 50,
      }),
      null,
    );
    assert.throws(
      () =>
        readLocalSupabaseStatusEnv({
          cwd: process.cwd(),
          required: true,
          timeoutMs: 50,
        }),
      /timed out after 50ms/,
    );
  }));

test("resolve helpers prefer explicit env over local status env", () => {
  const env = {
    TEST_DATABASE_URL: "explicit-test-db",
    SUPABASE_PROJECT_URL: "https://explicit.example",
    VITE_SUPABASE_ANON_KEY: "explicit-anon",
    SERVICE_ROLE_KEY: "explicit-service",
  };
  const statusEnv = {
    DB_URL: "status-db",
    API_URL: "http://127.0.0.1:54321",
    ANON_KEY: "status-anon",
    SERVICE_ROLE_KEY: "status-service",
  };

  assert.equal(resolveLocalSupabaseDbUrl({ env, statusEnv }), "explicit-test-db");
  assert.equal(resolveLocalSupabaseApiUrl({ env, statusEnv }), "https://explicit.example");
  assert.equal(resolveLocalSupabaseAnonKey({ env, statusEnv }), "explicit-anon");
  assert.equal(resolveLocalSupabaseServiceRoleKey({ env, statusEnv }), "explicit-service");
});

test("resolve helpers fall back to local status env when explicit env is blank", () => {
  const env = {};
  const statusEnv = {
    DB_URL: "status-db",
    API_URL: "http://127.0.0.1:54321",
    ANON_KEY: "status-anon",
    SERVICE_ROLE_KEY: "status-service",
  };

  assert.equal(resolveLocalSupabaseDbUrl({ env, statusEnv }), "status-db");
  assert.equal(resolveLocalSupabaseApiUrl({ env, statusEnv }), "http://127.0.0.1:54321");
  assert.equal(resolveLocalSupabaseAnonKey({ env, statusEnv }), "status-anon");
  assert.equal(resolveLocalSupabaseServiceRoleKey({ env, statusEnv }), "status-service");
});

test("service-role resolution ignores browser-exposed aliases", () => {
  const env = {
    [browserServiceRoleAlias]: "browser-service",
  };
  assert.equal(resolveLocalSupabaseServiceRoleKey({ env }), "");
  assert.equal(
    resolveLocalSupabaseServiceRoleKey({
      env,
      statusEnv: { SERVICE_ROLE_KEY: "status-service" },
    }),
    "status-service",
  );
});

test("primeProcessEnvFromLocalSupabase fills blanks only and preserves explicit env", () =>
  withFakePnpm(
    `printf 'API_URL=http://127.0.0.1:54321\\nANON_KEY=status-anon\\nSERVICE_ROLE_KEY=status-service\\n'`,
    () => {
      const targetEnv = {
        VITE_SUPABASE_URL: "https://explicit.example",
        VITE_SUPABASE_ANON_KEY: "explicit-anon",
        SERVICE_ROLE_KEY: "explicit-service",
      };

      const statusEnv = primeProcessEnvFromLocalSupabase(targetEnv, {
        cwd: process.cwd(),
        fillApiUrl: true,
        fillAnonKey: true,
        fillServiceRole: true,
        required: true,
      });

      assert.equal(statusEnv.API_URL, "http://127.0.0.1:54321");
      assert.equal(targetEnv.VITE_SUPABASE_URL, "https://explicit.example");
      assert.equal(targetEnv.SUPABASE_URL, "https://explicit.example");
      assert.equal(targetEnv.SUPABASE_PROJECT_URL, "https://explicit.example");
      assert.equal(targetEnv.VITE_SUPABASE_ANON_KEY, "explicit-anon");
      assert.equal(targetEnv.SUPABASE_ANON_KEY, "explicit-anon");
      assert.equal(targetEnv.SERVICE_ROLE_KEY, "explicit-service");
      assert.equal(targetEnv.SUPABASE_SERVICE_ROLE_KEY, "explicit-service");
    },
  ));

test("optional priming skips the local CLI when every requested value is explicit", () =>
  withFakePnpm(
    `echo "local Supabase CLI should not run" >&2
exit 99`,
    () => {
      const targetEnv = {
        VITE_SUPABASE_URL: "https://production.example",
        VITE_SUPABASE_ANON_KEY: "explicit-anon",
        SUPABASE_SERVICE_ROLE_KEY: "explicit-service",
      };

      const statusEnv = primeProcessEnvFromLocalSupabase(targetEnv, {
        cwd: process.cwd(),
        fillApiUrl: true,
        fillAnonKey: true,
        fillServiceRole: true,
        required: false,
      });

      assert.equal(statusEnv, null);
      assert.equal(targetEnv.VITE_SUPABASE_URL, "https://production.example");
      assert.equal(targetEnv.SUPABASE_URL, "https://production.example");
      assert.equal(targetEnv.SUPABASE_PROJECT_URL, "https://production.example");
      assert.equal(targetEnv.VITE_SUPABASE_ANON_KEY, "explicit-anon");
      assert.equal(targetEnv.SUPABASE_ANON_KEY, "explicit-anon");
      assert.equal(targetEnv.SUPABASE_SERVICE_ROLE_KEY, "explicit-service");
      assert.equal(targetEnv.SERVICE_ROLE_KEY, "explicit-service");
    },
  ));

const readScript = (name) =>
  fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

function migrationFolders(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-migration-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tracked = path.join(root, "migrations");
  const copy = path.join(root, "supabase", "migrations");
  fs.mkdirSync(tracked);
  fs.writeFileSync(path.join(tracked, "2_new.sql"), "");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "1_stale.sql"), "");
  return { tracked, copy };
}

// Runs `source`, cut from a script that would start a stack, with an inert Supabase CLI.
// `status` is what the stack reports, or null when it is stopped.
function runStackSource(source, { tracked, copy }, { action, status } = {}) {
  const cli = [];
  const output = [];
  let exitCode;
  const print = (line) => output.push(line);
  const exited = new Error("process.exit");
  try {
    vm.runInNewContext(source, {
      action,
      console: { log: print, warn: print, error: print },
      ensureSupabaseEmailTemplateMounts: () => {},
      fs,
      process: {
        env: {},
        exit: (code) => {
          exitCode ??= code;
          throw exited;
        },
      },
      readLocalSupabaseStatusEnv: () => status,
      repoRoot: path.dirname(tracked),
      resolveLocalSupabaseApiUrl,
      resolveLocalSupabaseDbUrl,
      resolveLocalSupabaseServiceRoleKey,
      resolveSupabaseStartMode: () => "full",
      runSupabase: (args) => {
        const migrations = fs.existsSync(copy) ? fs.readdirSync(copy) : [];
        cli.push([args.join(" "), ...migrations]);
      },
      supabaseMigrationsDir: tracked,
      supabaseProjectDir: path.dirname(copy),
      supabaseProjectMigrationsDir: copy,
    });
  } catch (error) {
    if (error !== exited) throw error;
  }
  return { cli, exitCode, output: output.join("\n") };
}

function runSupabaseStack(action, status, folders) {
  const source = readScript("supabase-stack.mjs");
  const start = source.indexOf("function syncSupabaseMigrationsDir()");
  return runStackSource(source.slice(start), folders, { action, status });
}

test("supabase:up prints only what the local stack reports, whatever the shell holds", (t) => {
  const folders = migrationFolders(t);
  const shell = process.env;
  t.after(() => {
    process.env = shell;
  });
  process.env = {
    DATABASE_URL: "hosted-db",
    SUPABASE_PROJECT_URL: "hosted-url",
    SUPABASE_SERVICE_ROLE_KEY: "hosted-service",
  };
  const hints = (status) =>
    runSupabaseStack("up", status, folders).output.match(/^ +[A-Z_]+: .*$/gm);

  assert.deepEqual(
    hints({
      DB_URL: "status-db",
      API_URL: "status-url",
      ANON_KEY: "status-anon",
      SERVICE_ROLE_KEY: "status-service",
    }),
    [
      "  DATABASE_URL:       status-db",
      "  ANON_KEY:           status-anon",
      "  SERVICE_ROLE_KEY:   status-service",
      "  SUPABASE_PROJECT_URL: status-url",
    ],
  );
  // A database-only stack reports neither keys nor an API.
  assert.deepEqual(hints({ DB_URL: "status-db" }), ["  DATABASE_URL:       status-db"]);
});

// A shell that has loaded a hosted project's settings, and what the local stack reports.
const hostedShell = {
  VITE_SUPABASE_URL: "hosted-url",
  VITE_SUPABASE_ANON_KEY: "hosted-anon",
  SUPABASE_SERVICE_ROLE_KEY: "hosted-service",
};
const localStatus =
  "printf 'API_URL=status-url\\nANON_KEY=status-anon\\nSERVICE_ROLE_KEY=status-service\\n'";

test("sync:supabase-local saves only what the local stack reports, whatever the shell holds", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-supabase-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  for (const name of [
    "sync-local-supabase-env.mjs",
    "set-local-frontend-env.mjs",
    "lib/localSupabaseEnv.mjs",
    "lib/privateEnvPaths.mjs",
  ]) {
    fs.writeFileSync(path.join(root, "scripts", name), readScript(name));
  }
  const sync = withFakePnpm(localStatus, () =>
    spawnSync(process.execPath, [path.join(root, "scripts", "sync-local-supabase-env.mjs")], {
      encoding: "utf8",
      // Not the whole shell: its INSTAFY_ENV_DIR would name the developer's own env files.
      env: { PATH: process.env.PATH, ...hostedShell },
    }),
  );
  assert.equal(sync.status, 0, sync.stderr);
  for (const file of [".env.supabase.local", "packages/frontend/.env.local"]) {
    const saved = fs.readFileSync(path.join(root, file), "utf8");
    assert.match(saved, /^VITE_SUPABASE_URL=status-url$/m, file);
    assert.doesNotMatch(saved, /hosted/, file);
  }
});

test("a failed provider seed does not print the database URL it used", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-provider-seed-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const fake = (name, body) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fake("pnpm", "echo DB_URL=status-db");
  fake("psql", '[ "$1" = --version ]');
  const script = fileURLToPath(new URL("../providers-seed.mjs", import.meta.url));
  const seed = spawnSync(process.execPath, [script, "default"], {
    encoding: "utf8",
    env: { PATH: bin, DATABASE_URL: "postgresql://postgres:hosted-password@hosted/postgres" },
  });
  assert.equal(seed.status, 1);
  assert.equal(seed.stdout + seed.stderr, "[providers-seed] psql failed with exit code 1\n");
});

// Runs test-e2e-supabase.mjs in `hostedShell` with inert commands: `codes` gives the exit code of
// those that fail, and `cli` answers for the Supabase CLI.
async function runSupabaseE2e(codes = {}, cli = localStatus) {
  const source = readScript("test-e2e-supabase.mjs");
  const start = source.indexOf("async function main()");
  const main = source.slice(start, source.indexOf("\nmain().catch(", start));
  const commands = [];
  const env = { ...hostedShell };
  const exited = new Error("process.exit");
  try {
    await vm.runInNewContext(`${main}\nmain();`, {
      console: { warn: () => {} },
      normalizeArgs: (args) => args,
      path,
      primeProcessEnvFromLocalSupabase: (...args) =>
        withFakePnpm(cli, () => primeProcessEnvFromLocalSupabase(...args)),
      process: {
        argv: [],
        env,
        exit: () => {
          throw exited;
        },
      },
      repoRoot: os.tmpdir(),
      runCommand: async (_command, [name]) => {
        commands.push(path.basename(name));
        return codes[name] ?? 0;
      },
    });
  } catch (error) {
    if (error !== exited) throw error;
  }
  return { commands, env };
}

test("test:e2e:supabase tests only the local stack it reset, whatever the shell holds", async () => {
  const { commands, env } = await runSupabaseE2e();
  assert.deepEqual(commands, ["supabase:reset", "test-e2e.mjs"]);
  assert.equal(env.VITE_SUPABASE_URL, "status-url");
  assert.doesNotMatch(Object.values(env).join(" "), /hosted/);
  // A database-only stack reports neither keys nor an API.
  await assert.rejects(
    runSupabaseE2e({}, "echo DB_URL=status-db"),
    /does not report its URL and keys/,
  );
});

test("supabase:reset and the other commands never run the CLI on stale migrations", async (t) => {
  const folders = migrationFolders(t);
  const status = { DB_URL: "status-db" };

  const reset = runSupabaseStack("reset", status, folders);
  assert.deepEqual(reset.cli, [["db reset --local --yes", "2_new.sql"]]);
  assert.equal(reset.exitCode, 0);
  const stopped = runSupabaseStack("reset", null, folders);
  assert.deepEqual([stopped.cli, stopped.exitCode], [[], 1], "a stopped stack is not started");

  const { scripts } = JSON.parse(readScript("../package.json"));
  assert.equal(scripts["supabase:reset"], "node scripts/supabase-stack.mjs reset");

  fs.rmSync(folders.tracked, { recursive: true });
  for (const action of ["reset", "migrate", "up"]) {
    const refused = runSupabaseStack(action, status, folders);
    assert.deepEqual([refused.cli, refused.exitCode], [[], 3], action);
    assert.match(refused.output, /Unable to copy migrations into \S+: \S/);
  }
  // test:e2e:supabase recycles the stack after other failed resets. Here that would only stop it.
  const afterReset = async (code) => (await runSupabaseE2e({ "supabase:reset": code })).commands;
  assert.deepEqual(await afterReset(3), ["supabase:reset"]);
  assert.deepEqual(await afterReset(1), [
    "supabase:reset",
    "supabase:down",
    "supabase:up",
    "supabase:reset",
  ]);
  // run-e2e-dev.mjs has its own function for the same copy.
  const launcher = readScript("run-e2e-dev.mjs");
  const start = launcher.indexOf("function syncSupabaseMigrationsDir()");
  const end = launcher.indexOf("function ensureOriginSigningKeys()", start);
  const migrate = `${launcher.slice(start, end)}\napplySupabaseMigrations();`;
  assert.throws(
    () => runStackSource(migrate, folders),
    /Unable to mirror Supabase migrations into \S+: \S/,
  );
});
