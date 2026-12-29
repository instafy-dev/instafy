import { useLayoutEffect, useRef } from "react";
import { suggestedConnector, type ConnectorRequest } from "./connectorOffer";
import { SKILL_CONNECTORS } from "./connectors";
import type { ConnectSheetController } from "./useConnectSheetState";
import type { useInstalledSkillNames } from "./useInstalledSkillNames";
import type { useSkillsImportFlow } from "./useSkillsImportFlow";

type Options = {
  draft: ConnectorRequest | null;
  /** Stop new offers while busy. Our own dispatch can cause this state. */
  disabled?: boolean;
  /** A draft-only suggestion cannot wait for the send's participation check. */
  checkingPeers?: boolean;
  sheet: ConnectSheetController;
  installed: Pick<ReturnType<typeof useInstalledSkillNames>, "states" | "loading">;
  included?: readonly { name: string }[];
  queue: ReturnType<typeof useSkillsImportFlow>["queueSkillImportTask"];
  clearDraft: () => void;
  sendOnly: () => void;
};

// An offer belongs to one press of Send in one draft. Manual Connect, a
// changed draft and another chat can never inherit permission to send it.
export function useConnectorOffer({ draft, disabled, checkingPeers, sheet, installed, included, queue, clearDraft, sendOnly }: Options) {
  const page = sheet.state;
  const request = page?.request;
  const includedHere = (name: string) => included?.some(pack => pack.name === name);
  const current = request && draft && page.target && !includedHere(page.target.skillName) && request.draftKey === draft.draftKey &&
    request.recipient === draft.recipient && request.text === draft.text;
  const live = useRef<typeof page>(null);
  const sending = useRef(false);
  useLayoutEffect(() => {
    // A cold send marks the chat as dispatching before it wakes the
    // machine. Only keep the same confirmed draft through that wait.
    live.current = current && ((!disabled && !checkingPeers) || sending.current) ? page : null;
    if (request && !live.current) sheet.close();
    return () => { live.current = null; };
  }, [page, sheet, current, request, disabled, checkingPeers]);

  const offer = (text: string) => {
    if (disabled || sending.current || !draft || draft.text !== text.trim()) return false;
    const target = suggestedConnector(text);
    if (!target) {
      // Only public IDs. The normal routing turn can propose one, never
      // choose its source, send the command or authorize access.
      if (!draft.text || draft.text.startsWith("/") || draft.text.includes("@") ||
          draft.text.includes("://") || draft.text.includes("\n")) return false;
      const pluginSetupCatalog = SKILL_CONNECTORS.filter(c => !includedHere(c.skillName)).map(c => c.id);
      return pluginSetupCatalog.length ? { pluginSetupCatalog } : false;
    }
    if (checkingPeers || includedHere(target.skillName)) return false;
    // The first lookup can fail while a space wakes up. Opening Connect
    // refreshes the listing. Confirmation still requires a verified absence.
    const state = installed.states.get(target.skillName);
    if (state && state !== "unavailable") return false;
    sheet.openConfirm(target, draft);
    return true;
  };

  const confirm = async () => {
    const target = page?.target;
    if (!target || !request || live.current !== page || sending.current ||
        installed.loading || installed.states.has(target.skillName)) return;
    sending.current = true;
    try {
      const queued = await queue({
        source: target.source, skillName: target.skillName, label: target.name, overwrite: false,
        request: {
          text: request.text, recipient: request.recipient,
          assertCurrent: () => {
            if (live.current !== page) throw new Error("The draft changed. Review it before connecting.");
          },
        },
      });
      if (queued) {
        clearDraft();
        if (live.current === page) sheet.close();
      }
    } finally { sending.current = false; }
  };

  const details = request && current ? {
    text: request.text,
    onSendOnly: () => {
      if (live.current !== page || sending.current) return;
      sheet.close();
      sendOnly();
    },
  } : undefined;
  return { offer, confirm, details };
}
