import { canStoreText } from "../../../conversations/chatDraft";
import type { requestComposerDecision } from "../../../services/runtimeController/composerDecision";
import { candidateLabel, type ContinuousTypingAgent } from "./continuousTypingRoute";

// Send already commits the entire message. The model may only choose one
// enabled recipient. It cannot change the text, split it, or defer the send.
export async function chooseManualRecipient(
  text: string,
  agents: readonly ContinuousTypingAgent[],
  projectId: string | null,
  credentialId: string | null,
  decide: typeof requestComposerDecision,
): Promise<string | null> {
  const general = agents.findIndex(agent => agent.isDefault);
  const fallback = agents[general]?.handle ?? null;
  if (!projectId || !credentialId || agents.length < 2 || agents.length > 12 ||
      text.length > 2000 || !canStoreText(text) || /[@＠﹫`\p{Cc}]/u.test(text)) return fallback;

  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 3000);
  try {
    const reply = await decide({
      projectId, credentialId, prefix: text, suffix: "", wholeRequest: true,
      candidates: agents.map(candidateLabel), defaultCandidate: general < 0 ? undefined : general,
      signal: abort.signal,
    });
    if (!abort.signal.aborted && reply.decision === "send" && reply.prefix === text &&
        reply.recipient !== undefined && Number.isInteger(reply.recipient)) {
      return agents[reply.recipient]?.handle ?? fallback;
    }
  } catch {
    // The optional decision service cannot turn a manual send into a broadcast.
  } finally {
    clearTimeout(timeout);
  }
  return fallback;
}
