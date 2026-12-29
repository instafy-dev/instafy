import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { PauseSolid, PlaySolid, WarningTriangle, Xmark } from "iconoir-react";
import { Button, Dialog, Tooltip, TooltipTrigger } from "react-aria-components";
import { StudioPopover } from "../../../components/aria/StudioPopover";

export type ContinuousTypingControl = {
  enabled: boolean;
  onToggle: () => void;
  disabledReason?: string | null;
  phase: "idle" | "checking" | "pending" | "sending" | "sent" | "held";
  prefix?: string | null;
  recipient?: string | null;
  message?: string | null;
  resumeBlocked?: boolean;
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

export function ContinuousTypingStatus({
  phase, prefix, recipient, message, disabledReason, resumeBlocked, stop, onToggleHold,
  anchorRef, buttonClassName = "",
}: ContinuousTypingControl & { anchorRef?: RefObject<HTMLElement | null>; buttonClassName?: string }) {
  const held = phase === "held";
  const sending = phase === "sending";
  const trigger = useRef<HTMLButtonElement>(null);
  // On narrow layouts the button sits below the draft. Keep both overlays above the editor.
  const anchor = anchorRef ?? trigger;
  const descriptionId = useId();
  const [open, setOpen] = useState(false);
  // Brief sync waits during an ordinary send should not flash a warning.
  const [blocked, setBlocked] = useState<string | null>(null);
  useEffect(() => {
    if (!disabledReason) return setBlocked(null);
    const timer = setTimeout(() => setBlocked(disabledReason), 650);
    return () => clearTimeout(timer);
  }, [disabledReason]);
  const warning = !sending && phase !== "sent" &&
    (message || (held || blocked === disabledReason ? disabledReason : null));
  useEffect(() => setOpen(false), [warning]);
  // Capture Escape even while focus is moving from the editor into the portal.
  useEffect(() => {
    if (!open) return;
    const owner = trigger.current?.ownerDocument;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    owner?.addEventListener("keydown", dismiss, true);
    return () => owner?.removeEventListener("keydown", dismiss, true);
  }, [open]);
  const fallback = phase === "pending" && prefix && (!globalThis.CSS?.highlights || typeof Highlight === "undefined");
  const target = !warning && recipient && (phase === "checking" || phase === "pending" || sending)
    ? `@${recipient}` : null;
  const action = warning ? "Auto-send needs attention" : sending ? "Sending" : held ? "Resume auto-send" : "Pause auto-send";
  const label = target ? `${action} to ${target}` : action;
  return (
    <div
      data-testid="chat-continuous-typing"
      data-phase={phase}
      data-state={warning ? "attention" : held ? "paused" : "active"}
      title={warning ? (open ? undefined : warning) : held || sending ? label : `${label} (Esc)`}
      className="me-1 flex flex-none"
    >
      <button
        ref={trigger}
        type="button"
        aria-haspopup={warning ? "dialog" : undefined}
        aria-expanded={warning ? open : undefined}
        aria-describedby={warning ? descriptionId : undefined}
        aria-label={label}
        aria-disabled={sending}
        aria-busy={sending}
        // A pointer press should leave the caret where the user was typing.
        onPointerDown={(event) => {
          if (event.currentTarget.ownerDocument.activeElement?.id === "studio-chat-input") {
            event.preventDefault();
          }
        }}
        onClick={() => {
          if (warning) setOpen(!open);
          else if (!sending) onToggleHold();
        }}
        className={`${buttonClassName} flex h-9 w-16 cursor-pointer touch-manipulation items-center justify-center rounded-full text-xs font-medium pointer-coarse:h-11 motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500 aria-busy:cursor-wait ${
          target ? "gap-0.5 px-1" : "gap-1 px-2"
        } ${
          warning
            ? "bg-amber-50 text-amber-800 hover:bg-amber-100 dark:bg-amber-400/15 dark:text-amber-200 dark:hover:bg-amber-400/25"
            : held
            ? "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-white/10 dark:text-slate-200 dark:hover:bg-white/15"
            : "bg-primary-50 text-primary-700 hover:bg-primary-100 dark:bg-primary-500/15 dark:text-primary-300 dark:hover:bg-primary-500/25"
        }`}
        data-testid="chat-continuous-typing-hold"
      >
        {warning ? <WarningTriangle aria-hidden="true" className="size-4 shrink-0" />
          : held ? <PlaySolid aria-hidden="true" className="size-3.5 shrink-0" />
          : <PauseSolid aria-hidden="true" className="size-3.5 shrink-0" />}
        {/* Swap the label in place so the draft never rewraps during routing. */}
        {target ? (
          <bdi data-testid="chat-continuous-typing-recipient" aria-hidden="true" className="truncate">
            {target}
          </bdi>
        ) : <span aria-hidden="true">Auto</span>}
      </button>
      <span role="status" aria-atomic="true" className="sr-only">
        {warning ? <span id={descriptionId}>{warning}</span> : phaseLabels[phase]}
        {target && <bdi> {target}</bdi>}
        {phase === "pending" && prefix ? (
          <> <bdi data-testid="chat-continuous-typing-prefix">{prefix}</bdi></>
        ) : null}
      </span>
      {warning && open ? (
        <StudioPopover
          isOpen triggerRef={anchor} onOpenChange={setOpen}
          placement="top end" offset={8} layout="menu" className="w-64 bg-white"
        >
          <Dialog aria-label="Auto-send" className="p-1 text-sm outline-none">
            <div className="flex items-start gap-1">
              <p className="min-w-0 flex-1 break-words leading-5">{warning}</p>
              <Button aria-label="Close" onPress={() => setOpen(false)}
                className="-mr-1 -mt-1 grid size-8 shrink-0 place-items-center rounded-full text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/10">
                <Xmark aria-hidden="true" className="size-4" />
              </Button>
            </div>
            {stop && (
              <Button className="mt-1 py-1 font-medium underline pointer-coarse:min-h-11" onPress={() => { setOpen(false); stop.onStop(); }}>
                Stop @{stop.handle}
              </Button>
            )}
            {!resumeBlocked && (!held || !disabledReason) && (
              <Button className="mt-1 py-1 font-medium text-primary-700 hover:underline pointer-coarse:min-h-11 dark:text-primary-300"
                onPress={() => { setOpen(false); onToggleHold(); }}>
                {held ? "Resume Auto" : "Pause Auto"}
              </Button>
            )}
          </Dialog>
        </StudioPopover>
      ) : fallback && !warning ? (
        <TooltipTrigger isOpen>
          <Tooltip triggerRef={anchor} placement="top end" offset={8}
            className="pointer-events-none max-w-[min(22rem,90vw)] truncate rounded-lg bg-slate-800 px-3 py-2 text-xs text-white">
            Sending soon · <bdi>{prefix}</bdi>
          </Tooltip>
        </TooltipTrigger>
      ) : null}
    </div>
  );
}
