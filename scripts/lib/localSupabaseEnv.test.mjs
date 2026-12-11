import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

test("supabase:reset and the other commands never run the CLI on stale migrations", (t) => {
  const folders = migrationFolders(t);
  const status = { DB_URL: "status-db" };

  const reset = runSupabaseStack("reset", status, folders);
  assert.deepEqual(reset.cli, [["db reset --local --yes", "2_new.sql"]]);
  assert.equal(reset.exitCode, 0);
  const stopped = runSupabaseStack("reset", null, folders);
  assert.deepEqual([stopped.cli, stopped.exitCode], [[], 1], "a stopped stack is not started");

  const { scripts } = JSON.parse(readScript("../package.json"));
  assert.equal(scripts["supabase:reset"], "node scripts/supabase-stack.mjs reset");
  assert.match(readScript("test-e2e-supabase.mjs"), /const resetArgs = \["supabase:reset"\];/);

  fs.rmSync(folders.tracked, { recursive: true });
  for (const action of ["reset", "migrate", "up"]) {
    const refused = runSupabaseStack(action, status, folders);
    assert.deepEqual([refused.cli, refused.exitCode], [[], 1], action);
    assert.match(refused.output, /Unable to copy migrations into \S+: \S/);
  }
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
