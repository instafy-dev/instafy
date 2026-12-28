import { useState } from "react";
import { Button } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import type { ControllerCredentialListItem } from "../../../sdk/instafy";
import { CredentialMenuSelect } from "./CredentialMenuSelect";
import type { PersonalBrowserAiTarget } from "./personalBrowserAi";

export type PersonalBrowserAiSetup = {
  message: string;
  action?: { actionLabel: string; onAction: () => void };
};

type SetupOptions = {
  target: PersonalBrowserAiTarget | null;
  credentials: ControllerCredentialListItem[];
  inventory: "unknown" | "loading" | "ready" | "missing" | "needs_default" | "error";
  pending?: boolean;
  failed?: boolean;
  onConnect: () => void;
  onAssign: (agentId: string, credentialId: string) => Promise<boolean>;
  onRetry: () => void;
};

// A connection belongs to the viewer. Using one for the selected agent is a
// separate decision from adding it, starting control, or sending the draft.
export function usePersonalBrowserAiSetup({ target, credentials, inventory, pending, failed, onConnect, onAssign, onRetry }: SetupOptions) {
  const [choosingFor, setChoosingFor] = useState<string | null>(null);
  const agentId = target?.agentId;
  const needsConnection = target?.kind === "managed" || target?.kind === "missing";
  const canChoose = needsConnection && agentId && credentials.length > 0;
  if (choosingFor && (!canChoose || choosingFor !== agentId)) setChoosingFor(null);
  let aiSetup: PersonalBrowserAiSetup | null = null;
  if (((target?.kind === "unknown" || needsConnection) && failed) || (needsConnection && inventory === "error")) {
    aiSetup = { message: "Couldn’t check your AI connections.", action: { actionLabel: "Retry", onAction: onRetry } };
  } else if ((target?.kind === "unknown" && pending) ||
      (needsConnection && (inventory === "loading" || inventory === "unknown" || (!canChoose && inventory === "needs_default")))) {
    aiSetup = { message: "Checking AI connections…" };
  } else if (canChoose) {
    aiSetup = {
      message: `Choose a personal AI connection for ${target.name} to use this device.`,
      action: { actionLabel: "Choose AI", onAction: () => setChoosingFor(agentId) },
    };
  } else if (needsConnection) {
    aiSetup = {
      message: `${target.name} needs a personal AI connection to use this device.${target.kind === "managed" ? " Instafy AI runs in the cloud." : ""}`,
      action: { actionLabel: "Connect your AI", onAction: onConnect },
    };
  } else if (target?.kind === "engine") {
    aiSetup = { message: `${target.name} can’t use this browser. Mention an agent with a personal AI connection.` };
  }
  const aiDialog = canChoose && choosingFor === agentId
    ? <ChooseDeviceAi key={agentId} agentId={agentId} name={target.name} credentials={credentials}
        onClose={() => setChoosingFor(null)} onConnect={onConnect} onAssign={onAssign} />
    : null;
  return { aiSetup, aiDialog };
}

function ChooseDeviceAi({ agentId, name, credentials, onClose, onConnect, onAssign }:
  Pick<SetupOptions, "credentials" | "onConnect" | "onAssign"> & { agentId: string; name: string; onClose: () => void }) {
  const [selection, setSelection] = useState<string | null>(() => credentials.length === 1 ? credentials[0].id : null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const selected = credentials.find(item => item.id === selection && !item.revokedAt);
  const title = `Choose AI for ${name}`;
  async function save() {
    if (!selected || saving) return;
    setSaving(true);
    setFailed(false);
    if (await onAssign(agentId, selected.id).catch(() => false)) {
      onClose();
    } else {
      setSaving(false);
      setFailed(true);
    }
  }
  return (
    <StudioDialogModal isOpen dialogAriaLabel={title} layout="editor" size="sm"
      isDismissable={!saving} isKeyboardDismissDisabled={saving}
      onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <StudioDialogHeader title={title} wrapTitle onClose={onClose} closeButtonDisabled={saving}
        description={`${name} will use this connection for future chats across your spaces. Your default AI stays the same.`} />
      <StudioDialogBody className="space-y-3">
        <CredentialMenuSelect credentials={credentials} value={selected?.id ?? null} disabled={saving}
          ariaLabel="AI connection" onSelect={id => { setSelection(id); setFailed(false); }}
          onConnectNew={() => { onClose(); onConnect(); }} />
        {failed ? <InlineNotice role="alert" tone="danger">Couldn’t update {name}. Check the connection and try again.</InlineNotice> : null}
      </StudioDialogBody>
      <StudioDialogFooter padding="default" divider className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" isDisabled={saving} onPress={onClose}>Cancel</Button>
        <Button variant="primary" isDisabled={!selected || saving} isPending={saving} onPress={() => void save()}>
          Use for {name}
        </Button>
      </StudioDialogFooter>
    </StudioDialogModal>
  );
}
