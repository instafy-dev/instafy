import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatMessageFileChange } from "../../types";
import { filterArtifactConversation } from "../artifactConversation";

const model = { kind: "model", path: "models/cube.glb" } as const;
const notes = { kind: "file", path: "docs/walk.md" } as const;
const map = { kind: "preview", previewId: "preview-harbor" } as const;
const mapConfigPath = "sites/harbor/map.config.json";
const oid = "a".repeat(40);

function row(id: string, metadata: Record<string, unknown> = {}, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "assistant", content: "", timestamp: 0, metadata, ...extra };
}
function prompt(id: string, context: unknown, mode = "auto") {
  return row(id, { run_id: id, prompt_metadata: { artifactContext: context, artifactAwareness: { mode, open: [notes] } } },
    { role: "user" });
}
function file(path: string, changeType: ChatMessageFileChange["changeType"] = "changed"): ChatMessageFileChange {
  return { path, workspacePath: path, label: path, changeType, lineRanges: [] };
}
function card(jobId: string, previewId = "preview-harbor") {
  return row("card-" + jobId, {
    jobId, details: { messageType: "action_request", details: { title: "Harbor", preview: { previewId, port: 8080, path: "/sites/spoof" } } },
  }, { messageType: "action_request" });
}

describe("filterArtifactConversation", () => {
  it("keeps the original rows in display order across interleaved jobs, folded output and a live draft", () => {
    const ask = row("ask", { run_id: "run1" }, { role: "user" });
    const preamble = row("answer", { job_id: "job1" });
    const draft = row("draft", { runId: "run1", jobId: "job1" });
    const report = row("report", { jobId: "job1" }, { files: [file(model.path)] });
    const thread = row("thread", { jobId: "job1", threadMessages: [null, report] }, { messageType: "agent_job_thread" });
    const other = prompt("other", notes);
    const result = filterArtifactConversation([ask, other, preamble, thread, row("other reply", { jobId: "other" }), draft], model);
    expect(result).toEqual([ask, preamble, thread, draft]);
    expect(result[2]).toBe(thread);
  });

  it("uses shared prompt ids and does not borrow a nearby request when the matching prompt is unloaded", () => {
    const ask = row("ask", { artifactContext: model }, { role: "user", promptId: "p" });
    const reply = row("reply", { jobId: "other-agent" }, { promptId: "p" });
    const orphan = row("orphan", {}, { promptId: "missing", files: [file(model.path)] });
    const note = row("note", {}, { role: "user" });
    expect(filterArtifactConversation([ask, note, reply, orphan], model)).toEqual([ask, reply, orphan]);
  });

  it("accepts an adjacent legacy pair, ignoring secondary tabs, plain text, labels and assistant-supplied context", () => {
    const ask = row("ask", { promptMetadata: { artifactContext: model, artifactAwareness: { mode: "auto", open: [notes] } } },
      { role: "user" });
    const reply = row("reply", { artifactContext: notes }, { content: notes.path });
    const rows = [ask, reply, row("later", {}, { files: [{ ...file("other/walk.md"), label: notes.path }] })];
    expect(filterArtifactConversation(rows, model)).toEqual([ask, reply]);
    expect(filterArtifactConversation(rows, notes)).toEqual([]);
  });

  it("does not mistake an auto-focused model for the subject of an unrelated write, but keeps picks, parts and copies", () => {
    const pair = (ask: ChatMessage, fileChange = file(notes.path)) =>
      [ask, row("reply-" + ask.id, { jobId: ask.id }, { files: [fileChange] })];
    const unrelated = pair(prompt("auto", model));
    const editedOther = pair(prompt("edited", model), file("other.glb"));
    const picked = pair(prompt("picked", model, "picked"));
    const part = pair(prompt("part", { ...model, modelSelection: { state: "verified", revision: oid, blobOid: oid, nodeIndex: 1 } }));
    const copy = pair(prompt("copy", model), file("copy.glb", "created"));
    const rows = [...unrelated, ...editedOther, ...picked, ...part, ...copy];
    expect(filterArtifactConversation(rows, model)).toEqual([...picked, ...part, ...copy]);
    expect(filterArtifactConversation(rows, { ...model, path: "copy.glb" })).toEqual(copy);
    expect(filterArtifactConversation(rows, notes)).toEqual([...unrelated, ...picked, ...part]);
  });

  it("includes structured reads, saved paths, lines and old revisions, preferring workspace paths to display paths", () => {
    const read = row("read", { artifacts: [{ kind: "apply/files", files: [
      { path: "walk.md", workspacePath: notes.path, change: { type: "read" } },
    ] }] });
    const saved = row("saved", {}, { commitRange: { base: oid, head: oid, source: "git", savedPaths: [notes.path] } });
    const lines = prompt("lines", { ...notes, startLine: 10, endLine: 12 });
    const version = prompt("version", { ...notes, revision: oid, blobOid: oid });
    const reply = row("new", { runId: "version" }, { files: [file("new.md")] });
    const rows = [read, saved, lines, version, reply];
    expect(filterArtifactConversation(rows, notes)).toEqual(rows);
    expect(filterArtifactConversation(rows, { kind: "file", path: "walk.md" })).toEqual([]);
  });

  it("associates a card with its single changed page and subsequent site edits, never by title or route", () => {
    const launch = card("one");
    const write = row("map", { jobId: "one" }, { files: [file(mapConfigPath)] });
    const later = row("data", {}, { files: [file("sites/harbor/data/points.geojson")] });
    const ask = row("site-ask", { prompt_metadata: { siteIntent: { previewId: map.previewId, verified: true } } }, { role: "user", promptId: "site" });
    const other = row("spoof", {}, { files: [file("sites/spoof/index.html")] });
    const rows = [launch, write, card("two", "preview-other"), other, later, ask];
    expect(filterArtifactConversation(rows, map)).toEqual([launch, write, later, ask]);
    expect(filterArtifactConversation(rows, { kind: "file", path: mapConfigPath })).toEqual([launch, write, later, ask]);
  });

  it("recovers a map's folder from a verified feature or pinned history even after a new preview opens", () => {
    const pick = prompt("pick", { ...map, mapSelection: { state: "verified", mapConfigPath, revision: oid,
      layerId: "points", featureId: "dock", configBlobOid: oid, layerBlobOid: oid } });
    const edit = row("map", {}, { files: [file(mapConfigPath)] });
    const reopened = prompt("new", { kind: "preview", previewId: "preview-again", mapConfigPath, revision: oid, blobOid: oid });
    expect(filterArtifactConversation([pick, edit, reopened], map)).toEqual([pick, edit, reopened]);
  });

  it("does not infer a folder from conflicting evidence, secondary tabs or unverified site claims", () => {
    const shown = [card("one"), row("map", { jobId: "one" }, { files: [file(mapConfigPath)] }),
      card("two"), row("other", { jobId: "two" }, { files: [file("sites/other/index.html")] })];
    const remaining = [row("later", {}, { files: [file(mapConfigPath)] }),
      row("site", { siteIntent: map, artifactAwareness: { open: [map] } }, { role: "user" })];
    expect(filterArtifactConversation([...shown, ...remaining], map)).toEqual(shown);
  });

  it("keeps actionable questions reachable without pulling in unrelated replies or previews", () => {
    const worker = row("worker", {
      details: { messageType: "action_request", details: { userInputRequestId: "e591808c-f039-47d1-891a-c3fb2337b571" } },
    }, { messageType: "action_request" });
    const direct = row("choice");
    const thread = row("thread", { threadMessages: [row("nested")] }, { messageType: "agent_job_thread" });
    const questions = new Map([["choice", { open: true }], ["nested", { open: true }], ["old", { open: false }]]);
    const rows = [card("other"), worker, row("old"), direct, thread, row("unrelated")];
    expect(filterArtifactConversation(rows, notes, questions)).toEqual([worker, direct, thread]);
  });

  it("rejects malformed or unavailable identities", () => {
    const rows = [prompt("bad", { ...notes, revision: "invalid" }), row("file", { artifacts: [
      { kind: "not-an-output", files: [{ path: notes.path }] },
    ] }, { files: [file("../secret")] })];
    expect(filterArtifactConversation(rows, notes)).toEqual([]);
    expect(filterArtifactConversation(rows, { kind: "file", path: "../secret" })).toEqual([]);
    expect(filterArtifactConversation(rows, { kind: "browser" })).toEqual([]);
    expect(filterArtifactConversation(rows, null)).toEqual([]);
  });
});
