import { PauseSolid, SendSolid } from "iconoir-react";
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
  phase, prefix, recipient, onToggleHold, buttonClassName = "", reserveRecipient,
}: ContinuousTypingControl & { buttonClassName?: string; reserveRecipient?: boolean }) {
  const held = phase === "held";
  const sending = phase === "sending";
  const target = recipient && (phase === "checking" || phase === "pending" || sending)
    ? `@${recipient}` : null;
  const action = sending ? "Sending…" : held ? "Resume auto-send" : "Pause auto-send (Esc)";
  return (
    <div
      data-testid="chat-continuous-typing"
      data-phase={phase}
      title={target ? `${action} · ${target}` : action}
      // Keep the text column stable when a recipient appears during review.
      className={`@container/auto-send flex min-w-9 flex-1 items-center pointer-coarse:min-w-11 ${
        reserveRecipient ? "@min-[30rem]/chat-composer:min-w-24" : ""
      }`}
    >
      <label
        className={`${buttonClassName} group relative flex size-9 flex-none items-center justify-center rounded-xl hover:bg-slate-100 pointer-coarse:size-11 dark:hover:bg-white/10 motion-safe:transition-colors has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary-500`}
        data-testid="chat-continuous-typing-hold"
      >
        {/* The input covers the thumb so a pointer can toggle it without
            moving focus out of the editor. Tab and Space retain native behavior. */}
        <input
          type="checkbox"
          role="switch"
          aria-label="Auto-send"
          checked={!held}
          aria-readonly={sending}
          aria-busy={sending}
          onPointerDown={(event) => {
            if (event.currentTarget.ownerDocument.activeElement?.id === "studio-chat-input") {
              event.preventDefault();
            }
          }}
          onChange={() => { if (!sending) onToggleHold(); }}
          className="absolute inset-0 z-10 size-full cursor-pointer touch-manipulation opacity-0 aria-busy:cursor-wait"
        />
        <span
          aria-hidden="true"
          className="flex h-5 w-8 items-center rounded-full bg-slate-200 group-has-checked:bg-primary-500/20 motion-safe:transition-colors dark:bg-white/15 dark:group-has-checked:bg-primary-400/30"
        >
          <span className="grid size-5 place-items-center rounded-full bg-slate-500 text-white shadow-sm group-has-checked:translate-x-3 group-has-checked:bg-primary-600 motion-safe:transition-[translate,background-color] dark:group-has-checked:bg-primary-500">
            {held ? <PauseSolid className="size-3" /> : <SendSolid className="size-3.5" />}
          </span>
        </span>
      </label>
      {target && (
        <bdi
          data-testid="chat-continuous-typing-recipient"
          aria-hidden="true"
          title={target}
          className="ml-1.5 hidden truncate text-xs font-medium text-slate-600 @min-[5.75rem]/auto-send:block dark:text-slate-300"
        >
          {target}
        </bdi>
      )}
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
