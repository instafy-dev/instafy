import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * How ChatPanel wires chat attachments into the composer, the send and the
 * merge notice. ChatPanel is wired to a dozen providers, so mounting it in
 * jsdom is not practical (see conversationRosterPlacement.test.ts). These
 * assertions read the source; what each piece does is covered by
 * useChatComposerAttachments, ChatComposerSurface, useChatSubmitDispatch,
 * workspaceFileStaleMerge and projectCapabilities tests.
 */
const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

function callArguments(source: string, callee: string): string {
  const start = source.indexOf(`${callee}({`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("});", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

function jsxProps(source: string, component: string): string {
  const start = source.indexOf(`<${component}\n`);
  expect(start).toBeGreaterThan(-1);
  // The element closes on its own line, at the indentation it opened with.
  const indent = source.slice(source.lastIndexOf("\n", start) + 1, start).match(/^\s*/)?.[0] ?? "";
  const end = source.indexOf(`\n${indent}/>`, start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("ChatPanel chat attachments", () => {
  it("takes the space's attachments answer from GET /projects/:id through useProject", () => {
    expect(chatPanel).toMatch(/chatAttachments,\n\s*\} = useProject\(\);/);
    expect(chatPanel).toContain(
      "const chatAttachmentsUnavailableReason = resolveChatAttachmentsUnavailableReason(chatAttachments);",
    );
  });

  it("turns the image button, paste and drop off with the reason when the server says none", () => {
    expect(callArguments(chatPanel, "useChatComposerAttachments")).toContain(
      "unavailableReason: chatAttachmentsUnavailableReason",
    );
    expect(jsxProps(chatPanel, "ChatComposerSurface")).toContain(
      "imageUploadUnavailableReason={chatAttachmentsUnavailableReason}",
    );
  });

  it("tracks the images a send carries instead of clearing the whole tray", () => {
    const dispatch = callArguments(chatPanel, "useChatSubmitDispatch");
    expect(dispatch).toContain("markImageAttachmentsSending,");
    expect(dispatch).toContain("removeSentImageAttachments,");
    expect(chatPanel).not.toContain("clearImageAttachments");
  });

  it("places the allowance notice by the composer only when the transcript gate is hidden", () => {
    const composer = jsxProps(chatPanel, "ChatComposerSurface");
    expect(composer).toMatch(/!chatVisible && credentialGateState && isManagedAiAllowanceUsedUp[^}]+composer-allowance-notice/);
    expect(composer).toContain("No Instafy AI prompts left. {describeManagedAiNextAvailable(");
  });

  it("sends a merge through the attachment-aware helper with the space's answer and the files it builds", () => {
    // Resolve the current draft at submission time, even when it needs attachments.
    expect(chatPanel).toContain("const merge = conflictForMerge(notice, current.activeProjectId, filesVersioningOriginId, file);");
    const merge = callArguments(chatPanel, "sendWorkspaceFileStaleMerge");
    expect(merge).toContain("notice: merge,");
    expect(merge).toContain("chatAttachments,");
    // The helper's options (the snapshot files) reach the submit flow as they are.
    expect(merge).toContain("submit: (prompt, options) => onSubmit(conversationId, prompt, options),");
    expect(chatPanel).not.toContain("buildWorkspaceFileStaleMergeRequest");
  });

  it("sends a restored stash as the composer's own draft, so the tray's images go with it", () => {
    const start = chatPanel.indexOf("const invokeSubmitMessage = useCallback<SubmitMessageFn>");
    const body = chatPanel.slice(start, chatPanel.indexOf("return submitted;", start));
    // A restored draft carries the tray images. Its override also rules
    // out spending an unrelated helper choice from the current composer.
    expect(body).toContain("const picker = !nextOverride && !metadata");
    expect(body).toMatch(
      /submitMessageRef\.current\(\s*nextOverride,[\s\S]*?restoredStash && restoredEnvelope \? \{ \.\.\.nextOptions, fromComposer: true \}\s*: picker\?\.choice \? \{ \.\.\.nextOptions, partnerChoice: picker\.choice \} : nextOptions,\s*\);/,
    );
  });

  it("shows and sends a restored revision or place independently of the current context picker", () => {
    // Browser routing and the attachment preview share one normalized draft.
    expect(chatPanel).toMatch(/const restoredComposerEnvelope = useMemo\(\(\) => restoredMessageStash\s*\? normalizeChatMessageStashEnvelope\(restoredMessageStash\.composerEnvelope\)/);
    expect(chatPanel).toContain("const restoredMetadata = restoredComposerEnvelope?.metadata ?? null;");
    expect(chatPanel).toMatch(/draftArtifactContext\(\s*restoredMetadata,/);
    expect(chatPanel).toContain("metadata: restoredContext.metadata,");
    expect(chatPanel).toContain("!editingQueuedItem && restoredContext.metadata?.artifactContext");
    expect(chatPanel).toMatch(/isArtifactVersion\(restoredArtifact\) \? artifactVersionLabel\(restoredArtifact\)\s*: !editingQueuedItem && restoredContext.label/);
    const toolbar = jsxProps(chatPanel, "ChatComposerSurface");
    expect(toolbar).toMatch(/restoredArtifactNotice=\{restoredLabel && restoredContext.blocked[\s\S]*?: restoredLabel \? [\s\S]*?\{restoredLabel\} · Restored draft/);
  });

  it("focuses a restored draft only after the editor has applied its text", () => {
    const start = chatPanel.indexOf("setRestoredMessageStash(stash);");
    const restore = chatPanel.slice(start, chatPanel.indexOf('showStatus("Draft restored.', start));
    expect(restore).toContain("chatInputRef.current?.focusAfterValueSync()");
    expect(restore).not.toContain("focusInput(");
  });

  it("drops the local restore on a person's clear, retaining it during the send's own temporary clear", () => {
    const start = chatPanel.indexOf("const handleChatInputChange = useCallback(");
    const body = chatPanel.slice(start, chatPanel.indexOf("latestInputValueRef.current = nextValue;", start));
    expect(body).toMatch(/if \(!nextValue\.trim\(\)\) \{[\s\S]*?if \(latestInputValueRef\.current\.trim\(\)\) setRestoredMessageStash\(null\);/);
    expect(body).not.toContain("removeServerMessageStash");
  });

  it("releases the submitted draft before cleanup can fail, preserving any newer restore", () => {
    const start = chatPanel.indexOf("shouldDeleteRestoredMessageStashAfterAction({");
    const body = chatPanel.slice(start, chatPanel.indexOf("return submitted;", start));
    expect(body).toMatch(/setRestoredMessageStash\(current => current === restoredStash \? null : current\);\s*try \{\s*await removeServerMessageStash\(restoredStash\.id\);/);
  });

  it("gives a failed send's restored draft its reply context back, by the words it sent", () => {
    // Not by the box here: the words come back in their own chat, which can be closed or open in a new tab by then.
    // Words that wait in the queue have not come back, and their link must not stay behind on the empty box.
    const start = chatPanel.indexOf("const invokeSubmitMessage = useCallback<SubmitMessageFn>");
    const body = chatPanel.slice(start, chatPanel.indexOf("return submitted;", start));
    expect(body).toMatch(
      /!submitted &&\s*!queued &&\s*!automatic &&\s*pendingReplyContext &&\s*pendingReplyContextRef\.current === null &&\s*shouldAttachPendingReplyContext\(pendingReplyContext, candidateMessage\)/,
    );
    expect(body).toContain("pendingReplyContextRef.current = pendingReplyContext;");
    expect(body).toContain("onQueued: () => { queued = true; options?.onQueued?.(); },");
    expect(body).toMatch(/\(submitted \|\| queued\) && !automatic &&/);
  });
});
