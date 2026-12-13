import { useState } from "react";
import { Button } from "../../../components/Button";
import type { AgentReview } from "../../../conversations/agentReview";
import { agentSteps } from "../../../conversations/agentHandoff";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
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
        <select className="max-w-40 cursor-pointer bg-transparent py-1 font-medium"
          aria-label={feedback ? "Choose who applies feedback" : "Choose reviewer"}
          value={recipient.handle} onChange={(event) => setPicked(event.target.value)}>
          {candidates.map(({ handle }) => <option key={handle} value={handle}>@{handle}</option>)}
        </select>
      </label>
      <Button type="button" variant="text" size="xs" tone="accent" onPress={() => {
        onDraft(reviewRequest(recipient.handle, handoff), undefined, {
          sourceMessageId: handoff.id, mode: feedback ? "feedback" : "review",
        });
      }}>{feedback ? handoff.shortened ? "Draft with excerpt" : "Draft with feedback" : "Draft review"}</Button>
      {handoff.savedLater ? <span>Saved later, possibly with newer edits.</span> : null}
    </>
  );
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
  const split = canEdit && !nextDraft && !reviewDraft ? splitAgentDraft(draft, steps) : null;
  const quote = reviewDraft ? handoff?.reply : handoff?.quoted;
  const handoffButton = canEdit && (!reviewDraft || reviewDraft.sourceMessageId === handoff?.id) && !multi && target && handoff && target !== handoff.handle &&
    draft.trim() && quote && !draft.includes(quote) && !busy;
  if (!reviewDraft && !nextDraft && !sticky && !repeated && !warning && !handoffButton && !(multi && draft.trim())) return null;
  const canJoin = nextDraft && canEdit && undo?.first === draft;
  const canRestore = nextDraft && canEdit && !draft.trim();
  const showRoute = !!target && (sticky || !!draft.trim()) && !canRestore;
  return (
    <div data-testid="agent-route-preview" className="mx-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-slate-50 px-3 py-1 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-200">
      {showRoute ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 py-1" data-testid="agent-route-targets">
          {targetHandles.map((handle, i) => {
            const route = routes.get(handle);
            const step = steps.find((entry) => entry.handle === handle);
            const together = !step?.dependent || !step.startsGroup;
            return (
              <span className="break-all" key={handle}>
                {i ? <span>{together ? "+ " : "→ "}</span> : null}
                {reviewDraft && !multi && canEdit && routes.has(handle) && draft.toLowerCase().startsWith(`@${handle} `) ? (
                  <select className="max-w-40 cursor-pointer bg-transparent py-1 font-medium" aria-label="Change recipient"
                    value={handle} onChange={(event) => onDraft(`@${event.target.value}${draft.slice(handle.length + 1)}`, undefined, reviewDraft)}>
                    {Array.from(routes.keys(), (name) => name === handoff?.handle && name !== handle
                      ? null : <option key={name} value={name}>@{name}</option>)}
                  </select>
                ) : sticky && !reviewDraft && canEdit && routes.has(handle) ? (
                  <label>
                    To{" "}
                    <select className="max-w-40 cursor-pointer bg-transparent font-medium" aria-label="Send follow-up to"
                      value={handle} onChange={(event) => onDraft(`@${event.target.value} ${draft}`, nextDraft)}>
                      {Array.from(routes.keys(), (name) => <option key={name} value={name}>@{name}</option>)}
                    </select>
                  </label>
                ) : <strong>@{handle}</strong>}
                {route?.provider ? ` · ${route.provider}${route.backup ? " (backup)" : ""}` : null}
                {route?.accountLabel && (reviewDraft || multi) ? ` · ${route.accountLabel}` : null}
              </span>
            );
          })}
        </div>
      ) : null}
      {reviewDraft ? <>
        {reviewRefusal ? <span role="alert" className="w-full py-1 text-amber-900 dark:text-amber-200">{reviewRefusal}</span> : null}
        {reviewDraft.mode === "review" ? <span>Review only · No publishing</span> : null}
        {reviewDraft.mode === "review" ? (
          <label className="flex items-center gap-1 py-1">
            <input type="checkbox" checked={!!reviewDraft.requireDifferentAi}
              onChange={(event) => onReviewChange?.({ ...reviewDraft, requireDifferentAi: event.target.checked })} />
            Require a different AI
          </label>
        ) : null}
        <Button type="button" variant="text" size="xs" onPress={() => onReviewChange?.()}>Regular message</Button>
      </> : null}
      {limited && warning && showRoute ? (
        <div className="flex flex-wrap items-center gap-x-2 text-amber-900 dark:text-amber-200">
          <span>{warning}</span>
          {onWait && !nextDraft && !reviewDraft ? <Button type="button" variant="text" size="xs" onPress={onWait}>Stash for later</Button> : null}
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
