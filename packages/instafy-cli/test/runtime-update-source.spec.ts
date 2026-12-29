import { chmod, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canUpdateRuntimeImage, checkRuntimeUpdate, currentRuntimeRevision } from "../src/runtime-update-source.js";

// No credentials, registry or Docker daemon required.
const runDocker = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: runDocker }));
afterEach(() => runDocker.mockReset());

const first = `sha256:${"1".repeat(64)}`;
const second = `sha256:${"2".repeat(64)}`;
const docker = (image: string) => ({ runner: "docker" as const, image });

function respond(value: string | Error) {
  runDocker.mockImplementationOnce((_command, _args, _options, callback) => {
    if (value instanceof Error) callback(value);
    else callback(null, value + "\n");
  });
}

describe("runtime image updates", () => {
  it.each([
    first, `registry.example/agent@${first}`, `registry.example/agent:stable@${first}`,
    "agent", "registry.example:5000/agent", "agent:", "--flag:stable", "registry.example/../agent:tag",
  ])("leaves pinned, untagged and invalid references alone (%s)", async (image) => {
    expect(canUpdateRuntimeImage(image)).toBe(false);
    expect(await checkRuntimeUpdate(docker(image), first)).toBeNull();
    expect(runDocker).not.toHaveBeenCalled();
  });

  it.each(["runtime-agent:local", "my_org/agent:dev"])("watches local tag %s without pulling", async (image) => {
    const source = docker(image);
    respond(first);
    respond(second);
    const running = await currentRuntimeRevision(source, "container-id");
    expect(await checkRuntimeUpdate(source, running)).toBe(second);
    expect(runDocker.mock.calls.map(([command, args]) => [command, ...args])).toEqual([
      ["docker", "container", "inspect", "--format", "{{.Image}}", "--", "container-id"],
      ["docker", "image", "inspect", "--format", "{{.Id}}", "--", image],
    ]);
  });

  it.each(["registry.example/org/agent:stable", "localhost:5000/agent:latest"])(
    "pulls only the chosen registry tag %s and returns the resolved ID only on change", async (image) => {
      respond(image);
      respond(first);
      respond(image);
      respond(second);
      expect(await checkRuntimeUpdate(docker(image), first)).toBeNull();
      expect(await checkRuntimeUpdate(docker(image), first)).toBe(second);
      expect(runDocker.mock.calls.map(([, args]) => args)).toEqual([
        ["pull", "--quiet", "--", image], ["image", "inspect", "--format", "{{.Id}}", "--", image],
        ["pull", "--quiet", "--", image], ["image", "inspect", "--format", "{{.Id}}", "--", image],
      ]);
      for (const [, , options] of runDocker.mock.calls) {
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(600_000);
      }
    },
  );

  it("does not fall back to a stale local tag or expose registry diagnostics on pull failure", async () => {
    respond(new Error("private registry details"));
    await expect(checkRuntimeUpdate(docker("registry.example/agent:stable"), first))
      .rejects.toThrow(/^Docker could not check the runtime image for updates\.$/);
    expect(runDocker).toHaveBeenCalledTimes(1);
  });

  it("refuses ambiguous image IDs", async () => {
    respond(`${first}\n${second}`);
    await expect(checkRuntimeUpdate(docker("agent:local"), first)).rejects.toThrow(/image ID/);
  });
});

it("detects an executable replacement of the same size and refuses links, empty files and missing permissions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "instafy-runtime-update-"));
  const bin = path.join(dir, "runtime-agent");
  const next = path.join(dir, "next");
  const source = { runner: "process" as const, bin };
  try {
    await writeFile(bin, "one", { mode: 0o755 });
    const revision = await currentRuntimeRevision(source);
    expect(await checkRuntimeUpdate(source, revision)).toBeNull();
    await writeFile(next, "two", { mode: 0o755 });
    await rename(next, bin);
    expect(await checkRuntimeUpdate(source, revision)).toBe(await currentRuntimeRevision(source));
    if (process.platform !== "win32") {
      await chmod(bin, 0o644);
      await expect(checkRuntimeUpdate(source, revision)).rejects.toThrow();
    }
    await writeFile(bin, "");
    await expect(checkRuntimeUpdate(source, revision)).rejects.toThrow(/unavailable/);
    await rename(bin, next);
    await writeFile(next, "three");
    await chmod(next, 0o755);
    await symlink(next, bin);
    await expect(checkRuntimeUpdate(source, revision)).rejects.toThrow(/unavailable/);
    expect(runDocker).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
