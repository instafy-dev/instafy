import { describe, expect, it } from "vitest";
import { draftMapContext, normalizeChatMessageStashEnvelope } from "../chatMessageStashEnvelope";

describe("draftMapContext", () => {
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
    const saved = draftMapContext(metadata);
    expect(saved).toEqual({ label: "Select the place again", metadata: {
      replyContext, artifactContext: { ...place, mapSelection: { state: "reselect" } },
    } });
    expect(draftMapContext(metadata, { previewId: "elsewhere", details })).toEqual(saved);
    expect(draftMapContext(saved.metadata)).toEqual(saved);
    expect(place.mapSelection.featureId).toBe("old");
  });

  it("shows and sends a fresh pick on the original map without retargeting other drafts", () => {
    const active = { previewId: "waterfront", details };
    expect(draftMapContext(draftMapContext(metadata).metadata, active)).toEqual({
      label: "Bakery", metadata: { replyContext, artifactContext: { ...place, mapSelection: details.selection } },
    });
    const other = { artifactContext: { kind: "preview", previewId: "waterfront", revision: "d".repeat(40) } };
    expect(draftMapContext(other, active)).toEqual({ metadata: other });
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
