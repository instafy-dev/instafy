import { describe, expect, it } from "vitest";
import { DEFAULT_CONVERSATION_SURFACES as empty } from "../conversationSurfaces";
import {
  fromConversationLayoutWire as decode, isConversationLayoutWire as valid, toConversationLayoutWire as encode,
} from "../conversationLayoutWire";

const file = (path: string) => ({ id: `file:${path}`, path });
const preview = (previewId: string) => ({ id: `preview:${previewId}`, previewId, title: "Preview" });
const map = preview("12ab4567-89ab-4cde-8123-456789abcdef");
const doc = file("plans/Öffentliche Räume.md");
const model = file("marker.glb");
const layout = {
  schemaVersion: 1, files: [doc.path, model.path], previewIds: [map.previewId],
  activeId: map.id, resourceId: map.id, context: "auto",
};
const views = {
  ...empty, files: [doc, model], previews: [map], activeId: map.id, resourceId: map.id, artifactId: map.id,
};

describe("private conversation layouts", () => {
  it("round-trips only open identities and focus, using local display defaults on arrival", () => {
    const local = {
      ...views, split: false, ratio: 0.41, recentViews: [map.id, "browser"], artifactPicked: true,
      artifactVersion: { id: map.id, revision: "a".repeat(40), blobOid: "b".repeat(40), mapConfigPath: "sites/a/map.config.json" },
      files: [{ ...doc, line: 42, draft: "private" }, { ...model, note: "private", yaw: 80 }],
      previews: [{ ...map, title: "Private", pageTitle: "Secret", viewerUrl: "https://private.test/" }],
      permissions: ["camera"], browser: { transport: "personal" },
    };
    expect(encode(local)).toStrictEqual(layout);
    expect(decode(layout)).toStrictEqual(views);
    expect(encode(decode(layout)!)).toStrictEqual(layout);
  });

  it("keeps Chat and its adjacent resource distinct, including a pause and a closed primary", () => {
    for (const [context, artifactId] of [["auto", model.id], ["paused", null], ["none", undefined]] as const) {
      const current = { ...views, activeId: "chat", resourceId: model.id, artifactId };
      const wire = { ...layout, activeId: "chat", resourceId: model.id, context };
      expect(encode(current)).toStrictEqual(wire);
      expect(decode(wire)).toStrictEqual(current);
    }
  });

  it("never resumes a browser selection or makes an arbitrary neighbor primary", () => {
    for (const artifactId of ["browser", null, undefined]) {
      const wire = encode({ ...views, activeId: "browser", resourceId: "browser", artifactId });
      expect(wire).toStrictEqual({ ...layout, activeId: "chat", resourceId: null, context: artifactId === null ? "paused" : "none" });
      const restored = decode(wire)!;
      expect(restored.activeId).toBe("chat");
      expect(restored.artifactId).toBe(artifactId === null ? null : undefined);
      expect(encode(restored)).toStrictEqual(wire);
    }
  });

  it("distinguishes cleared, empty but paused, and malformed layouts", () => {
    expect(encode({ ...empty, split: false, ratio: 0.41 })).toBeNull();
    expect(decode(null)).toStrictEqual(empty);
    const paused = { ...empty, artifactId: null };
    const wire = { schemaVersion: 1, files: [], previewIds: [], activeId: "chat", resourceId: null, context: "paused" };
    expect(encode(paused)).toStrictEqual(wire);
    expect(decode(wire)).toStrictEqual(paused);
    expect(decode({ ...wire, context: "none" })).toBeUndefined();
    expect(decode(undefined)).toBeUndefined();
  });

  it("filters private or mismatched local views without forwarding their ids", () => {
    const secret = file(".envrc");
    expect(encode({ ...views, files: [doc, secret, doc, { ...model, id: doc.id }],
      previews: [map, preview("not-a-uuid"), map], activeId: secret.id, resourceId: secret.id, artifactId: secret.id,
    })).toStrictEqual({ ...layout, files: [doc.path], activeId: "chat", resourceId: null, context: "none" });
  });

  it("bounds each list while encoding and rejects oversized received lists", () => {
    const files = Array.from({ length: 31 }, (_, i) => file(`${i}.md`));
    const previews = Array.from({ length: 11 }, (_, i) => preview(`12345678-9abc-4def-8123-${String(i).padStart(12, "0")}`));
    const wire = encode({ ...empty, files, previews })!;
    expect(wire.files).toHaveLength(30);
    expect(wire.previewIds).toHaveLength(10);
    expect(valid(wire)).toBe(true);
    expect(valid({ ...wire, files: files.map(item => item.path) })).toBe(false);
    expect(valid({ ...wire, previewIds: previews.map(item => item.previewId) })).toBe(false);
  });

  it("rejects unexpected fields, invalid identities and contradictory focus without partial hydration", () => {
    for (const invalid of [
      { schemaVersion: 2 }, { title: "x" }, { artifactVersion: {} }, { split: true }, { context: "picked" },
      { activeId: "browser" }, { activeId: model.id }, { activeId: null, resourceId: null, context: "none" },
      { activeId: "chat", resourceId: null }, { activeId: "chat", resourceId: "file:missing.md" },
      { files: "one.md" }, { files: [null] }, { files: [doc.path, doc.path] }, { files: [model] },
      ...["../other", "a//b", ".git/config", ".envrc", "/tmp/file", "file?token", "https://private.test/"].map(path => ({ files: [path] })),
      { previewIds: [map.previewId, map.previewId] }, { previewIds: [map] },
      ...[map.previewId.toUpperCase(), map.previewId.replaceAll("-", ""), "preview-id", "https://private.test/"]
        .map(id => ({ previewIds: [map.previewId, id] })),
    ]) {
      expect(decode({ ...layout, ...invalid })).toBeUndefined();
    }
  });
});
