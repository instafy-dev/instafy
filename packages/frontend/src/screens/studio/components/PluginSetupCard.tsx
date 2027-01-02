import { useContext, useLayoutEffect, useRef, useState } from "react";
import {
  messageAgentHandle, promptMetadataRecords, promptTargetAgentHandles, resolveLinkedRunPrompt, resolveNewestTurnPrompt,
} from "../../../conversations/runFailurePresentation";
import { wasRunStartedByPromptSentFromThisPage } from "../../../conversations/sentPromptRegistry";
import { buildSkillStartMessage } from "../../../conversations/skillCommands";
import { useConversation } from "../../../conversations/useConversation";
import type { ChatMessage } from "../types";
import { ChatActionCard } from "./ChatActionCard";
import { accessLine, buildConnectorImportMessage, PERSONAL_BROWSER_SETUP, SKILL_CONNECTORS } from "./connectors";
import { PluginOAuth } from "./device-auth/PluginOAuth";
import { CredentialSetupContext } from "./credentialSetup";
import { verifyInstalledConnector } from "./useInstalledSkillNames";

// The router can name a plugin. Only the person who sent this turn can
// authorize a command, built here from the current catalog and workspace.
export function PluginSetupCard({ message, projectId, details }: {
  message: ChatMessage;
  projectId: string | null;
  details: Record<string, unknown>;
}) {
  const host = useContext(CredentialSetupContext);
  const { activeConversationId, messages, hasMoreHistory, onSubmit } = useConversation();
  const offer = host?.offer;
  const agent = offer?.agent;
  const connector = SKILL_CONNECTORS.find(c => c.id === details.pluginSetup);
  const prompt = resolveLinkedRunPrompt(messages, message, wasRunStartedByPromptSentFromThisPage);
  const recipients = prompt && promptTargetAgentHandles(prompt);
  const responder = messageAgentHandle(message);
  const newest = resolveNewestTurnPrompt(messages, null);
  const latest = newest === prompt;
  const inContext = agent && activeConversationId && host?.userId && projectId && host.projectId === projectId &&
    connector && Object.keys(details).length === 1 && !offer.included.some(pack => pack.name === connector.skillName) &&
    message.role === "assistant" && !message.authorId && messages.some(row => row.id === message.id) &&
    (!responder || responder === agent);
  const allowed = inContext && prompt?.authorId === host.userId && promptMetadataRecords(prompt.metadata).some(record =>
    Array.isArray(record.pluginSetupCatalog) && record.pluginSetupCatalog.includes(connector.id)) &&
    recipients?.size === 1 && recipients.has(agent);

  const state = connector && offer?.states.get(connector.skillName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const pending = useRef(false);
  // A workspace check can outlive a change of account, agent or machine.
  // The setup command stays out of the transcript until acceptance.
  useLayoutEffect(() => () => { pending.current = false; },
    [allowed, latest, message.id, connector, projectId, host?.userId, host?.check, agent, activeConversationId, state]);

  // The card can be on the newest page while its authorizing prompt is on the previous one.
  if (inContext && !prompt && hasMoreHistory) {
    return <ChatActionCard title={`${connector.name} setup`} actions={[]}
      description={newest ? null : "Load older messages to review the request."} />;
  }
  if (!connector || !allowed || !host || !offer || !agent || !activeConversationId) {
    return <ChatActionCard title="This setup request is unavailable." actions={[]} />;
  }
  const name = connector.name;
  if (sent || !latest) {
    return <ChatActionCard title={`${name} setup`} actions={[]} />;
  }
  if (offer.loading) return <ChatActionCard title={`Checking ${name}…`} actions={[]} />;
  if (state && state !== "installed") {
    return <ChatActionCard title={`Check ${name} in Skills before starting setup.`}
      actions={[{ id: "retry", label: "Check again", onPress: () => void offer.refresh() }]} />;
  }

  const installed = state === "installed";
  const confirm = async () => {
    if (busy || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const assertDispatchCurrent = () => {
      if (!pending.current) throw new Error("Setup changed. Return to this chat to continue.");
    };
    try {
      if (installed) await verifyInstalledConnector(connector, host.check);
      assertDispatchCurrent();
      const command = installed ? buildSkillStartMessage(connector.skillName) : buildConnectorImportMessage(connector);
      await onSubmit(activeConversationId, command, {
        agentHandles: [agent], targetAgentHandles: [agent], assertDispatchCurrent, requireDispatch: true, expectedLaneIdle: true,
        callerReportsDispatchErrors: true, onWaitingMessageNotSent: () => undefined,
      });
      setSent(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t start setup. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const summary = installed ? "Check saved access." : connector.plugin.description;
  return <ChatActionCard
    title={<span className="flex items-center gap-2">
      <connector.mark className="h-5 w-5 shrink-0" aria-hidden />
      {installed ? `Continue ${name} setup?` : `Add ${name} to this space?`}
    </span>}
    description={connector.plugin.capabilities.browser === "personal" ? `${summary} ${PERSONAL_BROWSER_SETUP}` : summary}
    actions={[{
      id: "confirm", testId: "plugin-setup-confirm", variant: "primary",
      label: installed ? "Continue setup" : `Connect ${name}`, onPress: () => void confirm(),
      isDisabled: busy, isLoading: busy, loadingLabel: "Starting…",
    }]}
  >
    {!installed && <p className="text-xs">{accessLine(connector)}</p>}
    {connector.auth?.kind === "oauth" && !busy && <PluginOAuth connector={connector} />}
    {error && <p role="alert">{error}</p>}
  </ChatActionCard>;
}
