import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// The smoke runs when it is imported, so its choice of Supabase is cut from its source.
const source = fs.readFileSync(
  new URL("../../scripts/tri-client-local-camera-smoke.mjs", import.meta.url),
  "utf8",
);

function cut(from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`tri-client-local-camera-smoke.mjs has no ${from}`);
  return source.slice(start, end);
}

function smokeSupabase(env: Record<string, string>, dockerEnvLocal: Record<string, string>) {
  const code = `${cut("function pickEnvValue(", "function decodeBase64UrlJson(")}
${cut("const localSupabaseUrl =", "function resolveLocalReversePort(")}
({ url: localSupabaseUrl, serviceRoleKey: localSupabaseServiceRoleKey })`;
  return { ...vm.runInNewContext(code, { process: { env }, dockerEnvLocal }) };
}

describe("tri-client camera smoke", () => {
  it("signs its user up on the local stack, whatever Supabase the shell names", () => {
    const hostedShell = {
      SUPABASE_PROJECT_URL: "https://hosted.example.com",
      VITE_SUPABASE_URL: "https://hosted.example.com",
      SUPABASE_URL: "https://hosted.example.com",
      SUPABASE_SERVICE_ROLE_KEY: "hosted-service",
      SERVICE_ROLE_KEY: "hosted-service",
    };
    expect(smokeSupabase(hostedShell, {})).toEqual({ url: "http://127.0.0.1:54321", serviceRoleKey: null });
    expect(smokeSupabase(hostedShell, { SUPABASE_SERVICE_ROLE_KEY: "local-service" })).toEqual({
      url: "http://127.0.0.1:54321",
      serviceRoleKey: "local-service",
    });
    // An address asked for by name is used as given.
    expect(smokeSupabase({ ...hostedShell, TRI_CLIENT_SUPABASE_URL: "http://127.0.0.1:55321" }, {}).url).toBe(
      "http://127.0.0.1:55321",
    );
  });
});
