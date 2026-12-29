import { useLayoutEffect, useRef } from "react";
import { suggestedConnector, type ConnectorRequest } from "./connectorOffer";
import type { SkillConnector } from "./connectors";
import type { ConnectSheetController } from "./useConnectSheetState";
import { verifyInstalledConnector, type useInstalledSkillNames } from "./useInstalledSkillNames";
import type { useSkillsImportFlow } from "./useSkillsImportFlow";

type Options = {
  draft: ConnectorRequest | null;
  /** Stop new offers while busy. Our own dispatch can cause this state. */
  disabled?: boolean;
  sheet: ConnectSheetController;
  installed: Pick<ReturnType<typeof useInstalledSkillNames>, "states" | "loading" | "check">;
  included?: readonly { name: string }[];
  queue: ReturnType<typeof useSkillsImportFlow>["queueSkillImportTask"];
  clearDraft: () => void;
  sendOnly: () => void;
};

function sameDraft(a: ConnectorRequest, b: ConnectorRequest | null) {
  return b && a.draftKey === b.draftKey && a.recipient === b.recipient && a.text === b.text;
}

// An offer belongs to one press of Send in one draft. Manual Connect, a
// changed draft and another chat can never inherit permission to send it.
export function useConnectorOffer({ draft, disabled, sheet, installed, included, queue, clearDraft, sendOnly }: Options) {
  const page = sheet.state;
  const request = page?.request;
  const includedHere = (name: string) => included?.some(pack => pack.name === name);
  const current = request && page.target && !includedHere(page.target.skillName) && sameDraft(request, draft);
  const live = useRef<typeof page>(null);
  const sending = useRef<ConnectorRequest | null>(null);
  const check = installed.check;
  const installedCheck = page ? null : check;
  // A new copy or draft invalidates an in-flight check, even if the person
  // returns to the original chat before the old check resolves.
  useLayoutEffect(() => () => { sending.current = null; }, [draft?.draftKey, draft?.recipient, draft?.text, installedCheck]);
  useLayoutEffect(() => {
    // A cold send marks the chat as dispatching before it wakes the
    // machine. Only keep the same confirmed draft through that wait.
    live.current = current && (!disabled || sending.current) ? page : null;
    if (request && !live.current) sheet.close();
    return () => { live.current = null; };
  }, [page, sheet, current, request, disabled]);

  const offer = (text: string) => {
    if (disabled || !draft || draft.text !== text.trim()) return false;
    if (sending.current) return true;
    const target = suggestedConnector(text);
    if (!target || includedHere(target.skillName)) return false;
    // The first lookup can fail while a space wakes up. Opening Connect
    // refreshes the listing. Confirmation still requires a verified absence.
    const state = installed.states.get(target.skillName);
    // A named connection request for an installed integration belongs to
    // the plugin, before the general chat router might offer a website.
    if (target.secretNames.length && state === "installed") {
      void send(target, draft, true);
      return true;
    }
    if (state && state !== "unavailable") return false;
    sheet.openConfirm(target, draft);
    return true;
  };

  const confirm = async () => {
    const target = page?.target;
    if (!target || !request || live.current !== page || sending.current ||
        installed.loading || installed.states.has(target.skillName)) return;
    await send(target, request, false);
  };

  const send = async (target: SkillConnector, approved: ConnectorRequest, installedHere: boolean) => {
    sending.current = approved;
    try {
      const queued = await queue({
        source: target.source, skillName: target.skillName, label: target.name, overwrite: false,
        request: {
          text: approved.text, recipient: approved.recipient,
          ...(installedHere && { verifyInstalled: () => verifyInstalledConnector(target, check) }),
          assertCurrent: () => {
            if (sending.current !== approved || (!installedHere && live.current !== page)) {
              throw new Error("The draft changed. Review it before connecting.");
            }
          },
        },
      });
      if (queued) {
        clearDraft();
        if (!installedHere && live.current === page) sheet.close();
      }
    } finally { if (sending.current === approved) sending.current = null; }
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
