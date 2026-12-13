import { type ReactNode, useId, useState } from "react";
import { Button } from "../../../components/Button";
import { Checkbox } from "../../../components/Checkbox";
import { ControlChevron } from "../../../components/ControlChevron";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { guardedReview, type AgentReview } from "../../../conversations/agentReview";
import { agentSteps } from "../../../conversations/agentHandoff";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
import { DARK_DIVIDER_BORDER_CLASS, DARK_MESSAGE_BG_CLASS, DARK_PANEL_SOFT_BG_CLASS } from "../../../theme/darkSurfaces";
import { reviewRequest, splitAgentDraft, type AgentHandoff } from "./agentHandoffDraft";
import { firstRouteWarning, routeWarning, type AgentRoute } from "./agentRoute";

type PreviewProps = {
  draft: string;
  selection: ResolvedPromptAgentSelection;
  routes: ReadonlyMap<string, AgentRoute>;
  handoff: AgentHandoff | null;
  reviewDraft?: AgentReview;
  reviewRefusal?: string;
  supportsReview?: boolean;
  onReviewChange?: (review?: AgentReview) => void;
  onAddAgent?: () => void;
  nextDraft?: string;
  onDraft: (value: string, nextDraft?: string, review?: AgentReview) => void;
  onManage: (handle: string) => void;
  onWait?: () => void;
  disabled: boolean;
  canEdit: boolean;
  busy: boolean;
};

export function suggestedReviewer(routes: PreviewProps["routes"], handoff: AgentHandoff) {
  const candidates = Array.from(routes.values()).filter((route) => route.handle !== handoff.handle);
  const from = routes.get(handoff.handle);
  return candidates.find((r) => r.handle === handoff.feedbackTo)
    ?? candidates.find((r) => !r.blocked && from?.providerKey && r.providerKey && r.providerKey !== from.providerKey)
    ?? candidates.find((r) => !r.blocked) ?? candidates[0];
}

function ReviewAction({ handoff, routes, onAddAgent, onDraft }: Pick<PreviewProps, "routes" | "onAddAgent" | "onDraft"> & {
  handoff: AgentHandoff;
}) {
  const [picked, setPicked] = useState("");
  const candidates = Array.from(routes.values()).filter((route) => route.handle !== handoff.handle);
  const recipient = candidates.find((r) => r.handle === picked) ?? suggestedReviewer(routes, handoff);
  const feedback = !!handoff.feedbackTo;
  if (!recipient) return (
    <Button type="button" size="xs" variant="text" onPress={onAddAgent}>Add an agent for review</Button>
  );
  return (
    <>
      <label className="flex items-center gap-1">
        {feedback ? "Apply feedback with" : "Review with"}
        <select className="max-w-40 cursor-pointer bg-transparent py-1 font-medium pointer-coarse:min-h-11"
          aria-label={feedback ? "Choose who applies feedback" : "Choose reviewer"}
          value={recipient.handle} onChange={(event) => setPicked(event.target.value)}>
          {candidates.map(({ handle }) => <option key={handle} value={handle}>@{handle}</option>)}
        </select>
      </label>
      <Button type="button" variant="text" size="xs" tone="accent" onPress={() => {
        onDraft(reviewRequest(recipient.handle, handoff), undefined, {
          sourceMessageId: handoff.id, mode: feedback ? "feedback" : "request",
        });
      }}>{feedback ? handoff.shortened ? "Draft with excerpt" : "Draft with feedback" : "Draft review"}</Button>
      {handoff.savedLater ? <span>Saved later, possibly with newer edits.</span> : null}
    </>
  );
}

function ReviewOptions({ review, recipient, picker, refusal, onReviewChange }: {
  review: AgentReview;
  recipient?: AgentRoute;
  picker: ReactNode;
  refusal?: string;
  onReviewChange: PreviewProps["onReviewChange"];
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const hint = `${id}-hint`;
  const readOnly = review.mode === "review";
  const restrictions = [readOnly && "Read only", review.requireDifferentAi && "Different provider required"]
    .filter(Boolean).join(" · ");
  return (
    <>
      <Button type="button" variant="text" size="xs" tone="accent" className="shrink-0"
        aria-expanded={open} aria-controls={open ? id : undefined} onPress={() => setOpen(!open)}>
        Review options
        <span className={open ? "rotate-180" : undefined}><ControlChevron /></span>
      </Button>
      {!open && restrictions ? <Text as="span" variant="caption">{restrictions}</Text> : null}
      {refusal && <ReviewRefusal message={refusal} />}
      {open ? (
        <div id={id} className={`w-full min-w-0 space-y-1 border-t border-slate-200 py-1 [overflow-wrap:anywhere] ${DARK_DIVIDER_BORDER_CLASS}`}>
          {picker}
          {recipient ? (
            <Text variant="caption" tone="muted">
              {!picker && `@${recipient.handle} · `}{recipient.provider ?? "Provider unavailable"}
              {recipient.backup ? " (backup)" : ""}{recipient.accountLabel ? ` · ${recipient.accountLabel}` : ""}
            </Text>
          ) : null}
          <Checkbox label="Read only" aria-describedby={`${id}-scope`} isSelected={readOnly}
            onChange={(checked) => onReviewChange?.({ ...review, mode: checked ? "review" : "request" })} />
          <Text id={`${id}-scope`} variant="caption" className="pl-6">
            Instafy won’t save edits from this turn.
          </Text>
          <Checkbox label="Require a different provider" aria-describedby={hint}
            isSelected={!!review.requireDifferentAi}
            onChange={(requireDifferentAi) => onReviewChange?.({ ...review, requireDifferentAi })} />
          <Text id={hint} variant="caption" className="pl-6">
            If we can’t confirm a different provider, the draft stays open.
          </Text>
        </div>
      ) : null}
    </>
  );
}

function ReviewRefusal({ message }: { message: string }) {
  return <span role="alert" className="w-full py-1 text-amber-900 dark:text-amber-200">{message}</span>;
}

export function AgentRoutePreview({
  selection, routes, draft, nextDraft, handoff, onDraft, onManage, onWait, disabled, canEdit, busy,
  reviewDraft, reviewRefusal, onReviewChange, onAddAgent, supportsReview = true,
}: PreviewProps) {
  // Only the unsent follow-up is persisted with the chat's draft. Undo is local.
  const [undo, setUndo] = useState<{ first: string; original: string } | null>(null);
  if (disabled || (!reviewDraft && draft.trimStart().startsWith("/"))) return null;
  if (supportsReview && handoff && !handoff.partial && (handoff.feedbackTo || handoff.revision) && canEdit && !busy &&
      !nextDraft && !draft.trim() && !reviewDraft) {
    return (
      <div data-testid="agent-route-preview" className="mx-1 flex flex-wrap items-center gap-x-2 px-2 text-xs text-slate-700 dark:text-slate-200">
        <ReviewAction key={handoff.id} handoff={handoff} routes={routes} onDraft={onDraft} onAddAgent={onAddAgent} />
      </div>
    );
  }
  const { targetHandles, explicitMentionedHandles, mentionedHandles } = selection;
  const target = targetHandles[0];
  const multi = targetHandles.length > 1;
  const sticky = !explicitMentionedHandles.length && !!mentionedHandles.length;
  const active = targetHandles.map((handle) => routes.get(handle)).filter((route): route is AgentRoute => !!route);
  const now = Date.now();
  const limited = firstRouteWarning(active, now);
  const warning = routeWarning(active, now);
  const steps = explicitMentionedHandles.length ? agentSteps(draft, explicitMentionedHandles) : [];
  const repeated = steps.find((step) => step.repeated);
  const guarded = guardedReview(reviewDraft);
  const split = canEdit && !nextDraft && !guarded ? splitAgentDraft(draft, steps) : null;
  const quote = reviewDraft ? handoff?.reply : handoff?.quoted;
  const handoffButton = canEdit && (!reviewDraft || reviewDraft.sourceMessageId === handoff?.id) && !multi && target && handoff && target !== handoff.handle &&
    draft.trim() && quote && !draft.includes(quote) && !busy;
  if (!reviewDraft && !nextDraft && !sticky && !repeated && !warning && !handoffButton && !(multi && draft.trim())) return null;
  const canJoin = nextDraft && canEdit && undo?.first === draft;
  const canRestore = nextDraft && canEdit && !draft.trim();
  const showRoute = !!target && (sticky || !!draft.trim()) && !canRestore;
  const singleReview = !!reviewDraft && !multi;
  const picker = singleReview && showRoute && canEdit && routes.has(target) && draft.toLowerCase().startsWith(`@${target} `) ? (
    <Select native size="xs" tone="ghost" fullWidth={false} className="inline-block max-w-full shrink-0 align-middle"
      selectClassName="field-sizing-content pl-0 font-semibold" aria-label="Change recipient"
      value={target} onChange={(event) => onDraft(`@${event.target.value}${draft.slice(target.length + 1)}`, undefined, reviewDraft)}>
      {Array.from(routes.keys(), (name) => name === handoff?.handle && name !== target
        ? null : <option key={name} value={name}>@{name}</option>)}
    </Select>
  ) : null;
  return (
    <div data-testid="agent-route-preview" className={`mx-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-slate-50 px-3 py-1 text-xs text-slate-700 dark:text-slate-200 ${reviewDraft ? DARK_MESSAGE_BG_CLASS : DARK_PANEL_SOFT_BG_CLASS}`}>
      {showRoute && (!singleReview || reviewDraft.mode === "feedback") ? (
        <div className={singleReview ? "flex min-w-0 max-w-full items-center" : "flex min-w-0 flex-wrap items-center gap-x-2 py-1"}
          data-testid="agent-route-targets">
          {targetHandles.map((handle, i) => {
            const route = routes.get(handle);
            const step = steps.find((entry) => entry.handle === handle);
            const together = !step?.dependent || !step.startsGroup;
            return (
              <div className={singleReview ? "flex min-w-0 items-center gap-1" : "break-all"} key={handle}>
                {i ? <span>{together ? "+ " : "→ "}</span> : null}
                {singleReview && picker ? picker : sticky && !reviewDraft && canEdit && routes.has(handle) ? (
                  <label>
                    To{" "}
                    <select className="max-w-40 cursor-pointer bg-transparent font-medium" aria-label="Send follow-up to"
                      value={handle} onChange={(event) => onDraft(`@${event.target.value} ${draft}`, nextDraft)}>
                      {Array.from(routes.keys(), (name) => <option key={name} value={name}>@{name}</option>)}
                    </select>
                  </label>
                ) : <strong className="break-all">@{handle}</strong>}
                {!singleReview && <>
                  {route?.provider ? ` · ${route.provider}${route.backup ? " (backup)" : ""}` : null}
                  {route?.accountLabel && (reviewDraft || multi) ? ` · ${route.accountLabel}` : null}
                </>}
              </div>
            );
          })}
        </div>
      ) : null}
      {reviewDraft && reviewDraft.mode !== "feedback" ? (
        <ReviewOptions key={reviewDraft.sourceMessageId} review={reviewDraft} picker={picker} refusal={reviewRefusal}
          recipient={showRoute && !multi ? routes.get(target) : undefined} onReviewChange={onReviewChange} />
      ) : reviewDraft ? <>
        <Button type="button" variant="text" size="xs" onPress={() => onReviewChange?.()}>Switch to regular message</Button>
        {reviewRefusal && <ReviewRefusal message={reviewRefusal} />}
      </> : null}
      {limited && warning && showRoute ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-amber-900 [overflow-wrap:anywhere] dark:text-amber-200">
          <span>{warning}</span>
          {onWait && !nextDraft && !guarded ? <Button type="button" variant="text" size="xs" onPress={onWait}>Stash for later</Button> : null}
          <Button type="button" variant="text" size="xs" onPress={() => onManage(limited.handle)}>Change AI</Button>
        </div>
      ) : null}
      {repeated ? <span>@{repeated.handle} runs once. Send the next step separately.</span> :
        multi && steps[0] && draft.slice(0, steps[0].index).trim() ?
          <span>Each agent gets the whole message. To run in order, start with @{steps[0].handle}.</span> :
        steps.some((s) => s.dependent) && multi ?
          <span>{split ? "Agents can read saved files. Split to share a reply." : "Agent replies stay separate."}</span> : null}
      {split ? (
        <Button type="button" variant="text" size="xs" tone="accent" onPress={() => {
          setUndo({ first: split.first, original: draft });
          onDraft(split.first, split.second);
        }}>Split into drafts</Button>
      ) : null}
      {nextDraft ? (
        <div className="flex w-full min-w-0 items-center gap-2">
          <span className="truncate" title={nextDraft}>Next draft · {nextDraft}</span>
          {canRestore || canJoin ? (
            <Button type="button" variant="text" size="xs" tone="accent" className="shrink-0" onPress={() => {
              onDraft(canJoin && undo ? undo.original : nextDraft);
              setUndo(null);
            }}>{canJoin ? "Undo split" : "Use draft"}</Button>
          ) : null}
        </div>
      ) : null}
      {handoffButton ? (
        <Button type="button" variant="text" tone="accent" size="xs"
          onPress={() => onDraft(`${draft.trimEnd()}\n${quote}`, nextDraft)}>
          Add @{handoff.handle}’s {handoff.shortened ? "excerpt" : "reply"}{handoff.revision && !reviewDraft ? " + revision" : ""}
        </Button>
      ) : null}
    </div>
  );
}
