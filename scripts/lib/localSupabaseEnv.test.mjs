import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  databasesElsewhere,
  isDatabaseOnThisComputer,
  parseShellEnv,
  primeProcessEnvFromLocalSupabase,
  readLocalSupabaseStatusEnv,
  resolveLocalOnlyDbUrl,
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

const scriptPath = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const readScript = (name) => fs.readFileSync(scriptPath(name), "utf8");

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

const hostedDb = "postgresql://postgres:hosted-password@db.example.com:5432/postgres";
const localDb = "postgresql://postgres:local-password@127.0.0.1:54322/postgres";

test("a database address is on this computer only when every host in it is", () => {
  for (const here of [
    localDb,
    "postgres://postgres@localhost/postgres",
    "postgresql://postgres@LOCALHOST:5432/postgres",
    "postgresql://postgres@127.0.1.1/postgres",
    "postgresql://postgres@[::1]:54322/postgres",
    "postgresql://postgres@host.docker.internal:54322/postgres",
    "postgresql:///postgres",
    "postgresql:///postgres?host=/var/run/postgresql",
    "postgresql://%2Fvar%2Frun%2Fpostgresql/postgres",
  ]) {
    assert.equal(isDatabaseOnThisComputer(here), true, here);
  }
  for (const elsewhere of [
    hostedDb,
    "postgresql://postgres@localhost.example.com/postgres",
    "postgresql://localhost@db.example.com/postgres",
    "postgresql://postgres@127.0.0.1/postgres?host=db.example.com",
    "postgresql://postgres@127.0.0.1/postgres?hostaddr=203.0.113.7",
    "postgresql://postgres@127.0.0.1,db.example.com/postgres",
    "postgresql:///postgres?host=/tmp,db.example.com",
    "postgresql:///postgres?service=hosted",
    // Postgres clients read up to the "@" as the user and password, and connect to db.example.com.
    "postgresql://127.0.0.1?@db.example.com/postgres",
    "postgresql://postgres@%zz/postgres",
    // Not an address this can read.
    "host=127.0.0.1 dbname=postgres",
    "",
  ]) {
    assert.equal(isDatabaseOnThisComputer(elsewhere), false, elsewhere);
  }
});

test("local commands take a shell's database only when it is on this computer", () => {
  const statusEnv = { DB_URL: localDb };
  for (const key of [
    "DATABASE_URL",
    "SUPABASE_DB_URL",
    "SUPABASE_LOCAL_DB_URL",
    "DB_URL",
    "POSTGRES_URL",
    "POSTGRES_CONNECTION_STRING",
  ]) {
    assert.deepEqual(databasesElsewhere({ [key]: hostedDb }), [key]);
    assert.equal(resolveLocalOnlyDbUrl({ env: { [key]: hostedDb }, statusEnv }), localDb, key);
    assert.equal(resolveLocalOnlyDbUrl({ env: { [key]: hostedDb } }), "", key);
    const own = "postgresql://postgres@127.0.0.1:55432/own";
    assert.equal(resolveLocalOnlyDbUrl({ env: { [key]: own }, statusEnv }), own, key);
  }
  // Whoever sets this one means these commands.
  assert.equal(
    resolveLocalOnlyDbUrl({ env: { TEST_DATABASE_URL: hostedDb, DATABASE_URL: localDb }, statusEnv }),
    hostedDb,
  );
  assert.deepEqual(databasesElsewhere({ TEST_DATABASE_URL: hostedDb, DATABASE_URL: " " }), []);
});

/**
 * Runs one of the scripts (or the module at an absolute path) in a shell that holds `env` and
 * nothing else. Every command it starts is a stand-in: `pnpm` answers as a running local stack, and
 * each one's call is kept in `calls`.
 */
function runWithStandIns(t, script, args, env) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-local-commands-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, "calls");
  for (const name of ["pnpm", "cargo", "docker", "psql", "node", "lsof", "ps", "pgrep"]) {
    const answer = name === "pnpm" ? `\necho 'DB_URL=${localDb}'` : "";
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\necho "${name} $* pg=$PGHOSTADDR$PGSERVICE tests=$TEST_DATABASE_URL database=$DATABASE_URL" >> '${log}'${answer}\n`,
      { mode: 0o755 },
    );
  }
  const run = spawnSync(process.execPath, [path.resolve(scriptPath("."), script), ...args], {
    encoding: "utf8",
    env: { PATH: bin, HOME: bin, ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  return { status: run.status, output: run.stdout + run.stderr, calls };
}

test("controller tests run on the local stack in a shell that holds a hosted database", (t) => {
  const run = runWithStandIns(t, "test-controller.mjs", ["some_test"], { DATABASE_URL: hostedDb });
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /^\[test-controller\] Not used, .* not known to be on this computer: DATABASE_URL\. /m);
  assert.match(run.output, /^\[test-controller\] Database: 127\.0\.0\.1:54322\/postgres$/m);
  assert.doesNotMatch(run.output, /hosted-password/);
  const tests = run.calls.filter((call) => call.startsWith("cargo "));
  assert.equal(tests.length, 1);
  assert.ok(tests[0].endsWith(` tests=${localDb} database=${localDb}`), tests[0]);
});

test("controller tests run on the database TEST_DATABASE_URL names, and don't print its password", (t) => {
  const run = runWithStandIns(t, "test-controller.mjs", [], {
    DATABASE_URL: "postgresql://postgres@another.example.com/postgres",
    TEST_DATABASE_URL: hostedDb,
  });
  assert.equal(run.status, 0, run.output);
  assert.equal(run.output.trim(), "[test-controller] Database: db.example.com:5432/postgres");
  assert.equal(run.calls.length, 1, run.calls.join("\n"));
  assert.ok(run.calls[0].endsWith(` tests=${hostedDb} database=${hostedDb}`), run.calls[0]);
  // None of these says which part of it is the password.
  for (const address of [
    "postgresql://postgres:123/hosted-password@db.example.com/postgres",
    "postgresql://postgres:123?hosted-password@db.example.com/postgres",
    "host=db.example.com password=hosted-password",
  ]) {
    const { output } = runWithStandIns(t, "test-controller.mjs", [], { TEST_DATABASE_URL: address });
    assert.equal(output.trim(), "[test-controller] Database: the one TEST_DATABASE_URL names");
  }
});

test("a local stack's providers are never seeded into a hosted database", (t) => {
  const seeded = (args, env) => {
    const { calls } = runWithStandIns(t, "providers-seed.mjs", args, { PGSERVICE: "hosted", ...env });
    const addresses = calls.filter((call) => call.startsWith("psql -d ")).map((call) => call.split(" ")[2]);
    // psql is the last command, and its PGSERVICE comes after the SQL.
    return [...addresses, calls.at(-1).match(/ pg=(\S*) /)[1]];
  };
  const own = "postgresql://postgres@127.0.0.1:55432/own";
  assert.deepEqual(seeded(["default"], { DATABASE_URL: hostedDb, POSTGRES_URL: hostedDb }), [localDb, ""]);
  assert.deepEqual(seeded(["default"], { DATABASE_URL: own }), [own, ""]);
  // The local controller does not use these.
  assert.deepEqual(seeded(["default"], { TEST_DATABASE_URL: hostedDb, DB_URL: own }), [localDb, ""]);
  // An operator's command, for the database its address names.
  assert.deepEqual(seeded(["hetzner"], { DATABASE_URL: hostedDb }), [hostedDb, "hosted"]);
});

test("the commands that start the local controller start nothing in a shell that holds a hosted database", (t) => {
  for (const [script, ...args] of [
    ["run-e2e-dev.mjs", "up"],
    ["run-e2e-dev.mjs", "controller:start"],
    ["live-env.mjs", "up"],
    ["test-live.mjs"],
  ]) {
    const run = runWithStandIns(t, script, args, { DATABASE_URL: hostedDb });
    assert.equal(run.status, 1, script);
    assert.match(run.output, /DATABASE_URL names a database that is not known to be on this computer/);
    assert.doesNotMatch(run.output, /hosted-password/);
    assert.deepEqual(run.calls, [], script);
  }
});

test("a hosted database in docker/.env.local does not reach the local controller either", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-dev-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(scriptPath("lib"), path.join(root, "scripts", "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "docker"));
  for (const [file, text] of [
    ["scripts/run-e2e-dev.mjs", readScript("run-e2e-dev.mjs")],
    ["docker/docker-compose.runtime.yml", ""],
    ["docker/.env.local", `DATABASE_URL=${hostedDb}\n`],
    // What `up` and `controller:start` do, without the Supabase they would look for on its own ports.
    ["start.mjs", 'import { startRuntimeSimulator } from "./scripts/run-e2e-dev.mjs";\nawait startRuntimeSimulator();\n'],
  ]) {
    fs.writeFileSync(path.join(root, file), text, { mode: 0o600 });
  }
  const run = runWithStandIns(t, path.join(root, "start.mjs"), [], {
    CONTROLLER_PORT: "9",
    DEV_PROVIDER_ENDPOINT: "http://127.0.0.1:9",
  });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /DATABASE_URL names a database that is not known to be on this computer/);
  assert.doesNotMatch(run.output, /hosted-password/);
  assert.deepEqual(run.calls.filter((call) => !call.startsWith("pnpm ")), []);
});

test("the auth email check signs its user up on the local stack only", async (t) => {
  const standIn = async (name) => {
    const asked = [];
    const server = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      response.statusCode = request.url === "/auth/v1/health" ? 200 : 500;
      response.end(name);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return { asked, url: `http://127.0.0.1:${server.address().port}` };
  };
  const [local, hosted] = [await standIn("local"), await standIn("hosted")];
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-auth-email-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(bin, "pnpm"),
    `#!/bin/sh\nprintf 'API_URL=${local.url}\\nANON_KEY=status-anon\\n'\n`,
    { mode: 0o755 },
  );
  const check = spawn(process.execPath, [scriptPath("auth-email-smoke.mjs")], {
    env: { PATH: bin, SUPABASE_URL: hosted.url, SUPABASE_ANON_KEY: "hosted-anon" },
    stdio: "ignore",
  });
  const [status] = await once(check, "exit");
  assert.equal(status, 1);
  assert.deepEqual(local.asked, ["GET /auth/v1/health", "POST /auth/v1/otp"]);
  assert.deepEqual(hosted.asked, []);
});

test("the live tunnel test signs its users up on the local stack only", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-test-live-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, "calls");
  // Every call answers as the running local stack and keeps the Supabase it was given.
  fs.writeFileSync(
    path.join(bin, "pnpm"),
    `#!/bin/sh\necho "$* supabase=$SUPABASE_URL,$SUPABASE_ANON_KEY,$SUPABASE_SERVICE_ROLE_KEY" >> '${log}'\n${localStatus}\n`,
    { mode: 0o755 },
  );
  const shell = { SUPABASE_URL: "hosted-url", SUPABASE_ANON_KEY: "hosted-anon", SUPABASE_SERVICE_ROLE_KEY: "hosted-service" };
  const liveTest = (env) => {
    fs.rmSync(log, { force: true });
    const run = spawnSync(process.execPath, [scriptPath("test-live.mjs")], {
      encoding: "utf8",
      env: { PATH: bin, ...shell, ...env },
    });
    assert.equal(run.status, 0, run.stderr);
    return fs.readFileSync(log, "utf8").split("\n").find((call) => call.startsWith("-C packages/instafy-cli test:live "));
  };
  assert.equal(liveTest({}), "-C packages/instafy-cli test:live supabase=status-url,status-anon,status-service");
  // A remote target is the shell's to name.
  assert.equal(
    liveTest({ LIVE_TARGET: "remote" }),
    "-C packages/instafy-cli test:live supabase=hosted-url,hosted-anon,hosted-service",
  );
});

test("a failed provider seed does not print the database URL it used", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-provider-seed-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const fake = (name, body) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fake("pnpm", `echo 'DB_URL=${localDb}'`);
  fake("psql", '[ "$1" = --version ]');
  for (const command of ["default", "hetzner"]) {
    const seed = spawnSync(process.execPath, [scriptPath("providers-seed.mjs"), command], {
      encoding: "utf8",
      env: { PATH: bin, DATABASE_URL: hostedDb },
    });
    assert.equal(seed.status, 1);
    assert.equal(seed.stdout + seed.stderr, "[providers-seed] psql failed with exit code 1\n");
  }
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
