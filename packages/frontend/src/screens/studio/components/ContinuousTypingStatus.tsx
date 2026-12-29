import { PauseSolid, PlaySolid } from "iconoir-react";
import { Button } from "react-aria-components";

export type ContinuousTypingControl = {
  enabled: boolean;
  onToggle: () => void;
  disabledReason?: string | null;
  phase: "idle" | "checking" | "pending" | "sending" | "sent" | "held";
  prefix?: string | null;
  recipient?: string | null;
  message?: string | null;
  onToggleHold: () => void;
  onCorrectLast?: () => void;
  stop?: { handle: string; onStop: () => void };
};

const phaseLabels = {
  idle: "Continuous typing on",
  // Keep the live region quiet during repeated checks while typing.
  checking: "Continuous typing on",
  pending: "Sending soon",
  sending: "Sending…",
  sent: "Sent",
  held: "Continuous typing paused",
};

// Only take up another line if the draft needs attention or the browser
// can't show the pending selection directly in the editor.
export function ContinuousTypingNotice({ phase, disabledReason, message, prefix, stop }: ContinuousTypingControl) {
  const warning = phase !== "sending" && phase !== "sent" && (message || disabledReason);
  const fallback = phase === "pending" && (!globalThis.CSS?.highlights || typeof Highlight === "undefined");
  if (!warning && !fallback) return null;
  return (
    <div role="status" className="mb-1 break-words text-xs text-amber-800 dark:text-amber-200">
      {warning || <div className="truncate">Sending soon · <bdi title={prefix ?? undefined}>{prefix}</bdi></div>}
      {stop && (
        <Button className="ml-1 rounded px-1 py-1 font-semibold underline" onPress={stop.onStop}>
          Stop @{stop.handle}
        </Button>
      )}
    </div>
  );
}

export function ContinuousTypingStatus({
  phase, prefix, recipient, onToggleHold, buttonClassName = "",
}: ContinuousTypingControl & { buttonClassName?: string }) {
  const held = phase === "held";
  const sending = phase === "sending";
  const target = recipient && (phase === "checking" || phase === "pending" || sending)
    ? `@${recipient}` : null;
  const action = sending ? "Sending" : held ? "Resume auto-send" : "Pause auto-send";
  const label = target ? `${action} to ${target}` : action;
  return (
    <div
      data-testid="chat-continuous-typing"
      data-phase={phase}
      title={held || sending ? label : `${label} (Esc)`}
      className="me-1 flex flex-none"
    >
      <button
        type="button"
        aria-label={label}
        aria-disabled={sending}
        aria-busy={sending}
        // A pointer press should leave the caret where the user was typing.
        onPointerDown={(event) => {
          if (event.currentTarget.ownerDocument.activeElement?.id === "studio-chat-input") {
            event.preventDefault();
          }
        }}
        onClick={() => { if (!sending) onToggleHold(); }}
        className={`${buttonClassName} flex h-9 w-16 cursor-pointer touch-manipulation items-center justify-center rounded-full text-xs font-medium pointer-coarse:h-11 motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500 aria-busy:cursor-wait ${
          target ? "gap-0.5 px-1" : "gap-1 px-2"
        } ${
          held
            ? "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-white/10 dark:text-slate-200 dark:hover:bg-white/15"
            : "bg-primary-50 text-primary-700 hover:bg-primary-100 dark:bg-primary-500/15 dark:text-primary-300 dark:hover:bg-primary-500/25"
        }`}
        data-testid="chat-continuous-typing-hold"
      >
        {held ? <PlaySolid aria-hidden="true" className="size-3.5 shrink-0" />
          : <PauseSolid aria-hidden="true" className="size-3.5 shrink-0" />}
        {/* Swap the label in place so the draft never rewraps during routing. */}
        {target ? (
          <bdi data-testid="chat-continuous-typing-recipient" aria-hidden="true" className="truncate">
            {target}
          </bdi>
        ) : <span aria-hidden="true">Auto</span>}
      </button>
      <span role="status" aria-atomic="true" className="sr-only">
        {phaseLabels[phase]}
        {target && <bdi> {target}</bdi>}
        {phase === "pending" && prefix ? (
          <> <bdi data-testid="chat-continuous-typing-prefix">{prefix}</bdi></>
        ) : null}
      </span>
    </div>
  );
}
