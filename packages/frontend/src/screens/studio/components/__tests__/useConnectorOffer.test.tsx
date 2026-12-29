// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectSheetState } from "../useConnectSheetState";
import { useConnectorOffer } from "../useConnectorOffer";
import { suggestedConnector } from "../connectorOffer";
import type { ConnectorSkillState } from "../useInstalledSkillNames";

const draft = { draftKey: "chat", text: "Open this room scan", recipient: "octo" };
const spatial = suggestedConnector(draft.text)!;
const check = vi.fn(), clearDraft = vi.fn(), sendOnly = vi.fn(), queue = vi.fn();
let sheet: ReturnType<typeof useConnectSheetState>;
let connector: ReturnType<typeof useConnectorOffer>;
function Harness({ request = draft, state, loading = false, included, disabled }: {
  request?: typeof draft | null; state?: ConnectorSkillState; loading?: boolean; included?: { name: string }[]; disabled?: boolean;
}) {
  sheet = useConnectSheetState();
  const states = new Map(state ? [[suggestedConnector(request?.text ?? "")?.skillName ?? spatial.skillName, state]] : []);
  connector = useConnectorOffer({ draft: request, installed: { states, loading, check }, included, disabled, sheet, queue, clearDraft, sendOnly });
  return null;
}

describe("Connect from a draft", () => {
  let root: Root;
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.createElement("div"));
    vi.resetAllMocks();
    await act(async () => root.render(<Harness />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function offer() {
    await act(async () => { expect(connector.offer(draft.text)).toBe(true); });
    expect(sheet.state?.target).toBe(spatial);
    expect(connector.details?.text).toBe(draft.text);
    expect(queue).not.toHaveBeenCalled();
  }

  it("only sends on confirmation and clears the draft only after acceptance", async () => {
    await offer();
    queue.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => connector.confirm());
    expect(queue).toHaveBeenCalledWith(expect.objectContaining({
      skillName: spatial.skillName, source: spatial.source, overwrite: false,
      request: { text: draft.text, recipient: "octo", assertCurrent: expect.any(Function) },
    }));
    expect(clearDraft).not.toHaveBeenCalled();
    expect(sheet.state?.request).toEqual(draft);
    await act(async () => { await Promise.all([connector.confirm(), connector.confirm()]); });
    expect(queue).toHaveBeenCalledTimes(2);
    expect(clearDraft).toHaveBeenCalledTimes(1);
    expect(sheet.state).toBeNull();
  });

  it("cancel keeps the request, and send only bypasses setup exactly once", async () => {
    await offer();
    await act(async () => sheet.close());
    expect(sendOnly).not.toHaveBeenCalled();
    await offer();
    const send = connector.details!.onSendOnly;
    await act(async () => send());
    send();
    expect(sendOnly).toHaveBeenCalledTimes(1);
    expect(queue).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
    await act(async () => sheet.openConfirm(spatial));
    expect(connector.details).toBeUndefined();
  });

  it.each([null, { ...draft, text: "Changed" }, { ...draft, draftKey: "new" }, { ...draft, recipient: "another" }])(
    "drops the offer on changed permissions, text, chat or recipient, %o", async request => {
      await offer();
      const previous = connector;
      await act(async () => root.render(<Harness request={request} />));
      await act(async () => previous.confirm());
      previous.details!.onSendOnly();
      expect(sheet.state).toBeNull();
      expect(queue).not.toHaveBeenCalled();
      expect(sendOnly).not.toHaveBeenCalled();
    });

  it.each(["installed", "update", "changed", "disabled", "incomplete", "conflict"] as const)(
    "rechecks the listing on open and never replaces an existing or uncertain copy (%s)", async state => {
      await offer();
      await act(async () => root.render(<Harness loading />));
      await act(async () => connector.confirm());
      await act(async () => root.render(<Harness state={state} />));
      await act(async () => connector.confirm());
      await act(async () => sheet.close());
      expect(connector.offer(draft.text)).toBe(false);
      expect(queue).not.toHaveBeenCalled();
    });

  it("starts a verified installed connection once and guards the original chat while checking", async () => {
    const request = { ...draft, text: "Hey please connect with my Notion" };
    await act(async () => root.render(<Harness request={request} state="installed" />));
    let finish!: (ok: boolean) => void;
    queue.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    expect(connector.offer(request.text)).toBe(true);
    expect(connector.offer(request.text)).toBe(true);
    expect(sheet.state).toBeNull();
    expect(queue).toHaveBeenCalledOnce();
    const pending = queue.mock.calls[0][0].request;
    expect(pending).toMatchObject({ text: request.text, recipient: "octo" });
    check.mockResolvedValueOnce("changed").mockResolvedValueOnce("update").mockResolvedValueOnce("installed");
    await expect(pending.verifyInstalled()).rejects.toThrow("verify");
    await expect(pending.verifyInstalled()).rejects.toThrow("verify");
    await pending.verifyInstalled();
    expect(check).toHaveBeenCalledWith(suggestedConnector(request.text));
    await act(async () => root.render(<Harness request={{ ...request, draftKey: "other" }} />));
    expect(pending.assertCurrent).toThrow();
    await act(async () => { expect(connector.offer(request.text)).toBe(true); });
    expect(sheet.state?.target?.skillName).toBe("notion");
    finish(false);
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("rechecks a failed lookup in Connect and waits for a successful empty listing before setup", async () => {
    await act(async () => root.render(<Harness state="unavailable" />));
    await offer();
    await act(async () => connector.confirm());
    await act(async () => root.render(<Harness loading />));
    await act(async () => connector.confirm());
    expect(queue).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
    await act(async () => root.render(<Harness />));
    queue.mockResolvedValueOnce(true);
    await act(async () => connector.confirm());
    expect(queue).toHaveBeenCalledOnce();
    expect(queue.mock.calls[0][0].request.text).toBe(draft.text);
    expect(clearDraft).toHaveBeenCalledOnce();
  });

  it("leaves a bundled plugin to the machine", async () => {
    await act(async () => root.render(<Harness included={[{ name: spatial.skillName }]} />));
    expect(connector.offer(draft.text)).toBe(false);
  });

  it("keeps a confirmed draft through its own cold dispatch while blocking another send", async () => {
    let finish!: (ok: boolean) => void;
    queue.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await offer();
    const pending = connector.confirm();
    await act(async () => root.render(<Harness disabled />));
    expect(connector.offer(draft.text)).toBe(false);
    expect(queue.mock.calls[0][0].request.assertCurrent).not.toThrow();
    await act(async () => { finish(true); await pending; });
    expect(clearDraft).toHaveBeenCalledOnce();
    expect(sheet.state).toBeNull();
  });

  it("rejects a stale dispatch and never closes a newly opened sheet", async () => {
    let finish!: (ok: boolean) => void;
    queue.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await offer();
    const pending = connector.confirm();
    const request = queue.mock.calls[0][0].request;
    expect(request.assertCurrent).not.toThrow();
    await act(async () => sheet.openBrowse());
    expect(request.assertCurrent).toThrow();
    await act(async () => { finish(false); await pending; });
    expect(sheet.state?.stage).toBe("browse");
    expect(clearDraft).not.toHaveBeenCalled();
  });
});
