import { describe, expect, it } from "vitest";
import { acceptsDraftPick, draftArtifactContext, normalizeChatMessageStashEnvelope } from "../chatMessageStashEnvelope";

describe("draftArtifactContext", () => {
  it("blocks an unavailable draft file, filters nearby hints and preserves history", () => {
    const file = { kind: "file", path: "plans/harbor.txt" };
    const nearby = { kind: "file", path: "bench.txt" };
    const missing = new Set([file.path]);
    const metadata = { artifactContext: { ...file, startLine: 3, endLine: 4 }, replyContext: { id: "original" },
      artifactAwareness: { mode: "auto", open: [nearby] } };
    expect(draftArtifactContext(metadata, undefined, undefined, missing)).toMatchObject({
      blocked: true, metadata: { replyContext: metadata.replyContext },
    });
    expect(draftArtifactContext(metadata, undefined, undefined, missing).metadata).not.toHaveProperty("artifactContext");
    expect(draftArtifactContext(metadata)).toEqual({ metadata });
    const version = { ...file, revision: "a".repeat(40), blobOid: "b".repeat(40) };
    const pinned = { artifactContext: version, artifactAwareness: { mode: "picked", open: [file, nearby] } };
    expect(draftArtifactContext(pinned, undefined, undefined, missing)).toEqual({
      metadata: { artifactContext: version, artifactAwareness: { mode: "picked", open: [nearby] } },
    });
  });

  it("blocks a removed model even with a pick, omits nearby references and keeps a pinned revision", () => {
    const path = "models/chair.glb";
    const model = { kind: "model", path };
    const nearby = { kind: "file", path: "bench.txt" };
    const metadata = { artifactContext: { ...model, modelSelection: { state: "reselect" } },
      artifactAwareness: { mode: "picked", open: [model, nearby] } };
    const missing = new Set([path]);
    const selection = { state: "verified" as const, revision: "a".repeat(40), blobOid: "b".repeat(40), nodeIndex: 2 };
    const pick = { path, details: { selection, label: "Seat" } };
    expect(draftArtifactContext(metadata, undefined, pick, missing)).toMatchObject({
      blocked: true, label: "File unavailable", metadata: {},
    });
    const target = { ...model, revision: selection.revision, blobOid: selection.blobOid };
    expect(draftArtifactContext({ ...metadata, artifactContext: target }, undefined, pick, missing)).toEqual({
      metadata: { artifactContext: target, artifactAwareness: { mode: "picked", open: [nearby] } },
    });
    expect(draftArtifactContext(metadata, undefined, undefined, new Set()).label).toBe("Select the part again");
  });

  it("only enables fresh picks that the restored draft can use", () => {
    const model = { kind: "model", path: "table.glb" };
    const target = { ...model, modelSelection: { state: "reselect" } };
    expect(acceptsDraftPick(null, "model", model.path)).toBe(false);
    expect(acceptsDraftPick({ artifactContext: model }, "model", model.path)).toBe(false);
    expect(acceptsDraftPick({ artifactContext: target }, "model", "other.glb")).toBe(false);
    expect(acceptsDraftPick({ artifactContext: target }, "model", model.path)).toBe(true);
    expect(acceptsDraftPick({ artifactContext: { ...target, revision: "a".repeat(40) } }, "model", model.path)).toBe(false);
    expect(acceptsDraftPick(metadata, "preview", "waterfront")).toBe(true);
    expect(acceptsDraftPick(metadata, "preview", "other")).toBe(false);
    expect(acceptsDraftPick(metadata, "model", "waterfront")).toBe(false);
  });

  it("forgets a stashed node and accepts a fresh pick only from the same GLB", () => {
    const path = "models/table.glb";
    const selection = { state: "verified" as const, revision: "a".repeat(40), blobOid: "b".repeat(40), nodeIndex: 2 };
    const details = { selection, label: "Foot" };
    const metadata = { artifactContext: { kind: "model", path, modelSelection: selection } };
    const saved = draftArtifactContext(metadata);
    expect(saved).toEqual({ label: "Select the part again", metadata: {
      artifactContext: { kind: "model", path, modelSelection: { state: "reselect" } },
    } });
    expect(draftArtifactContext(metadata, undefined, { path: "table.glb", details })).toEqual(saved);
    expect(draftArtifactContext(saved.metadata, undefined, { path, details })).toEqual({ metadata, label: "Foot" });
  });

  const place = { kind: "preview", previewId: "waterfront", mapSelection: { state: "verified", featureId: "old" } };
  const replyContext = { messageId: "message-1" };
  const metadata = { replyContext, artifactContext: place };
  const details = {
    label: "Bakery", selection: {
      state: "verified", layerId: "cafes", featureId: "new", configBlobOid: "a".repeat(40),
      layerBlobOid: "b".repeat(40), revision: "c".repeat(40), mapConfigPath: "sites/port/map.config.json",
    },
  } as const;

  it("drops the old feature on stash, and a different map cannot take its place", () => {
    const saved = draftArtifactContext(metadata);
    expect(saved).toEqual({ label: "Select the place again", metadata: {
      replyContext, artifactContext: { ...place, mapSelection: { state: "reselect" } },
    } });
    expect(draftArtifactContext(metadata, { previewId: "elsewhere", details })).toEqual(saved);
    expect(draftArtifactContext(saved.metadata)).toEqual(saved);
    expect(place.mapSelection.featureId).toBe("old");
  });

  it("shows and sends a fresh pick on the original map without retargeting other drafts", () => {
    const active = { previewId: "waterfront", details };
    expect(draftArtifactContext(draftArtifactContext(metadata).metadata, active)).toEqual({
      label: "Bakery", metadata: { replyContext, artifactContext: { ...place, mapSelection: details.selection } },
    });
    const other = { artifactContext: { kind: "preview", previewId: "waterfront", revision: "d".repeat(40) } };
    expect(draftArtifactContext(other, active)).toEqual({ metadata: other });
  });
});

describe("normalizeChatMessageStashEnvelope", () => {
  it("restores targeting, browser, metadata, and runtime fields", () => {
    expect(
      normalizeChatMessageStashEnvelope({
        targetAgentHandles: ["@Octo", "octo", "planner"],
        browserPageTarget: {
          id: "page-1",
          url: "https://example.test/",
          host: "example.test",
          label: "Example",
        },
        browserLaunchMode: "new_page",
        metadata: { replyContext: { messageId: "message-1" } },
        runtimeOverride: {
          runtimeId: "runtime-1",
          runtimeDisplayName: "Desktop",
          preferRuntime: true,
        },
      }),
    ).toEqual({
      targetAgentHandles: ["octo", "planner"],
      browserPageTarget: {
        id: "page-1",
        url: "https://example.test/",
        host: "example.test",
        label: "Example",
      },
      browserLaunchMode: "new_page",
      metadata: { replyContext: { messageId: "message-1" } },
      runtimeOverride: {
        runtimeId: "runtime-1",
        runtimeDisplayName: "Desktop",
        preferRuntime: true,
      },
    });
  });

  it("fails closed to a text-only untargeted envelope", () => {
    expect(normalizeChatMessageStashEnvelope({ targetAgentHandles: [null], runtimeOverride: [] })).toEqual({
      targetAgentHandles: [],
      browserPageTarget: null,
      browserLaunchMode: null,
      metadata: null,
      runtimeOverride: null,
    });
  });
});
