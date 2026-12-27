import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tokenMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

// The real file reader, on a network that each test decides.
vi.mock("../runtimeController/core", () => ({
  normalizeOriginEndpointForClient: (value: string) => value,
  runtimeControllerEnabled: true,
}));
vi.mock("../runtimeController/origins", () => ({
  requestOriginAccessToken: tokenMock,
  fetchLocalWorkspacePresence: vi.fn().mockResolvedValue(null),
}));
vi.mock("../runtimeController/workspaceApply", () => ({ applyWorkspaceChangesViaOrigin: applyMock }));
vi.mock("../../sdk/instafy", async () => {
  const files = await import("../runtimeController/workspaceFiles");
  return {
    controllerClient: {
      workspace: {
        files: {
          read: files.readWorkspaceFileFromController,
          readAt: files.readWorkspaceFileAt,
          write: files.writeWorkspaceFileToController,
        },
      },
    },
  };
});

import {
  readProjectHardwareBindingStore,
  revokeProjectHardwareBinding,
  upsertProjectHardwareBinding,
} from "../runtimeController/hardwareBindings";
import {
  readProjectProviderBindingStore,
  revokeProjectProviderBinding,
  upsertProjectProviderBinding,
} from "../runtimeController/providerBindings";

const projectId = "project-1";

function answer(status: number, body: unknown) {
  fetchMock.mockImplementation(
    async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
}

function saved(text: string) {
  answer(200, { content_base64: btoa(text), mime_type: "application/json" });
}

function writtenKeys() {
  const [file] = applyMock.mock.calls[0][0].files as { content: string }[];
  return Object.keys((JSON.parse(file.content) as { bindings: object }).bindings);
}

const lists = [
  {
    list: "provider access",
    load: () => readProjectProviderBindingStore({ projectId }),
    grant: () =>
      upsertProjectProviderBinding({ projectId, providerId: "new", grantedCapabilities: ["project_content_read"] }),
    revoke: () => revokeProjectProviderBinding({ projectId, providerId: "old" }),
    old: { old: { providerId: "old", projectId, grantedCapabilities: ["project_content_read"] } },
    oldKey: "old",
    newKey: "new",
  },
  {
    list: "local device access",
    load: () => readProjectHardwareBindingStore({ projectId }),
    grant: () =>
      upsertProjectHardwareBinding({
        projectId,
        providerId: "hardware.serial",
        runtimeHostId: "new",
        grantedCapabilities: ["hardware_serial_probe"],
      }),
    revoke: () => revokeProjectHardwareBinding({ projectId, providerId: "hardware.serial", runtimeHostId: "old" }),
    old: { "hardware.serial@old": { providerId: "hardware.serial", projectId, runtimeHostId: "old" } },
    oldKey: "hardware.serial@old",
    newKey: "hardware.serial@new",
  },
];

const failures: [string, () => void][] = [
  ["there is no access token", () => tokenMock.mockResolvedValue(null)],
  ["the connection is lost", () => fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))],
  ["the read times out", () => fetchMock.mockRejectedValue(new DOMException("aborted", "AbortError"))],
  ["the machine does not answer", () => answer(502, { message: "origin proxy request failed" })],
  // These are 404s too, but none of them says that the file does not exist.
  ["the machine is no longer registered", () => answer(404, { message: "origin not registered" })],
  ["the machine's tunnel is gone", () => answer(404, "404 page not found\n")],
  ["the origin does not serve what is there", () => answer(404, { error: "reserved", code: "unsupported_entry" })],
];

describe.each(lists)("the list of $list", ({ load, grant, revoke, old, oldKey, newKey }) => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    tokenMock.mockResolvedValue({ originId: "origin-1", endpoint: "http://origin.test", token: "token" });
    applyMock.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe.each(failures)("when %s", (_when, fail) => {
    beforeEach(fail);

    it("loads as an error, not as an empty list", async () => {
      await expect(load()).rejects.toThrow("Couldn't load");
    });

    it("is not written anew with only the new grant", async () => {
      await expect(grant()).resolves.toBeNull();
      expect(applyMock).not.toHaveBeenCalled();
    });

    it("does not call access revoked that is still in the file", async () => {
      await expect(revoke()).resolves.toBe(false);
      expect(applyMock).not.toHaveBeenCalled();
    });
  });

  it("is empty when the origin says that the file does not exist", async () => {
    answer(404, { error: "file not found", code: "not_found" });
    await expect(load()).resolves.toEqual({ version: 1, bindings: {} });
    await expect(revoke()).resolves.toBe(true);
    expect(applyMock).not.toHaveBeenCalled();
    await expect(grant()).resolves.toMatchObject({ projectId });
    expect(writtenKeys()).toEqual([newKey]);
  });

  it("keeps the other grants when one is added", async () => {
    saved(JSON.stringify({ version: 1, bindings: old }));
    await expect(grant()).resolves.toMatchObject({ projectId });
    expect(writtenKeys()).toEqual(expect.arrayContaining([oldKey, newKey]));
  });

  it("starts over when the file is not valid JSON", async () => {
    saved("{not-json");
    await expect(load()).rejects.toThrow("not valid JSON");
    await expect(grant()).resolves.toMatchObject({ projectId });
    expect(writtenKeys()).toEqual([newKey]);
  });
});
