import type { ReactNode } from "react";
import type { ChatMessage } from "../types";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";

// Keep the speaker, account, actions requiring attention and safety notes
// outside the disclosure. Only the controller marks an intermediate reply.
export function EvidenceReading({
  message, children, inline = true,
}: { message: ChatMessage | null; children: ReactNode; inline?: boolean }) {
  const metadata = message?.metadata;
  if (
    message?.role !== "assistant" || metadata?.evidenceCheck !== "reading" ||
    (metadata.source !== "agent" && !(metadata.source === "controller" && metadata.kind === "evidence_helper_unavailable")) ||
    (metadata.outcome !== "succeeded" && metadata.outcome !== "failed")
  ) {
    return children;
  }
  const reader = extractAgentIdentityFromMetadata(metadata);
  return (
    <details className={`min-w-0 max-w-full ${inline ? "chat-evidence-inline" : ""}`} data-testid="chat-evidence-reading">
      <summary className="w-fit max-w-full cursor-pointer rounded-md py-2 text-sm text-slate-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500 pointer-coarse:py-3 dark:text-slate-300">
        {reader ? <span className="sr-only">@{reader.handle} </span> : null}
        {metadata.outcome === "failed" ? "Couldn’t check" : "Findings"}
      </summary>
      {children}
    </details>
  );
}
