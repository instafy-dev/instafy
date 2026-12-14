import { describe, expect, it } from "vitest";
import { acceptsDraftPick, draftArtifactContext, normalizeChatMessageStashEnvelope } from "../chatMessageStashEnvelope";

describe("draftArtifactContext", () => {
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
