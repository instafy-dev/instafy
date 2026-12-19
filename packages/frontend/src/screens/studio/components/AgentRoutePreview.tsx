import { type ReactNode, useId, useState } from "react";
import { Dialog } from "react-aria-components";
import { Xmark } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { Checkbox } from "../../../components/Checkbox";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import type { AgentMentionMenu } from "./useComposerAgentOptions";
import type { PartnerPicker } from "./useAutomaticPartner";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { guardedReview, type AgentReview } from "../../../conversations/agentReview";
import { agentSteps } from "../../../conversations/agentHandoff";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
import { DARK_PANEL_SOFT_BG_CLASS } from "../../../theme/darkSurfaces";
import { reviewRequest, splitAgentDraft, type AgentHandoff } from "./agentHandoffDraft";
import { firstRouteWarning, routeWarning, type AgentRoute } from "./agentRoute";

type PreviewProps = {
  draft: string;
  menu?: AgentMentionMenu;
  partnerPicker?: PartnerPicker;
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

// A handle can use the author's own connection. Only default to a different
// agent with a route, and never redirect quoted feedback to a third party.
function canReview(route: AgentRoute) {
  return !route.blocked && !!route.provider;
}

export function suggestedReviewer(routes: PreviewProps["routes"], handoff: AgentHandoff) {
  return Array.from(routes.values()).find(route =>
    route.handle !== handoff.handle && (!handoff.feedbackTo || route.handle === handoff.feedbackTo) && canReview(route),
  );
}

// Opening settings before drafting an older change would lose its revision.
// Name the author explicitly when that is the only draft we can offer.
export function savedChangeAction(routes: PreviewProps["routes"], handoff: AgentHandoff) {
  const reviewer = suggestedReviewer(routes, handoff);
  if (reviewer) return { handle: reviewer.handle, label: `Ask @${reviewer.handle} for feedback…` };
  const author = routes.get(handoff.handle);
  return author ? {
    handle: author.handle,
    label: `Ask @${author.handle}${canReview(author) ? "…" : " (unavailable)"}`,
  } : null;
}

// Not a valid @handle. Shared by the native selectors, never inserted into a draft.
const NEW_AGENT = ":new";

function reviewerOption(route: AgentRoute, author?: string) {
  const available = canReview(route);
  const label = !available ? " (unavailable)" : route.handle === author ? " (author)" : "";
  return <option key={route.handle} value={route.handle} disabled={!available}>@{route.handle}{label}</option>;
}

function ReviewAction({ handoff, routes, onAddAgent, onDraft }: Pick<PreviewProps, "routes" | "onAddAgent" | "onDraft"> & {
  handoff: AgentHandoff;
}) {
  const [picked, setPicked] = useState("");
  const choice = picked ? routes.get(picked) : suggestedReviewer(routes, handoff);
  const recipient = choice && canReview(choice) ? choice : null;
  const feedback = !!handoff.feedbackTo;
  const draftFor = (handle: string) => onDraft(reviewRequest(handle, handoff), undefined, {
    sourceMessageId: handoff.id, mode: "request",
  });
  const author = routes.get(handoff.handle);
  const solo = !feedback && routes.size === 1 && author && canReview(author);
  return (
    <>
      {!solo && Array.from(routes.values()).some(canReview) ? (
        <select className="field-sizing-content min-w-0 max-w-full cursor-pointer text-ellipsis bg-transparent py-1 font-medium pointer-coarse:min-h-11"
          aria-label={feedback ? "Choose who follows up" : "Choose agent"}
          value={recipient?.handle ?? ""} onChange={(event) => {
            if (event.target.value === NEW_AGENT) onAddAgent?.();
            else setPicked(event.target.value);
          }}>
          {!recipient ? <option value="" disabled>{feedback ? "Choose recipient" : "Choose agent"}</option> : null}
          {Array.from(routes.values(), route => reviewerOption(route, feedback ? undefined : handoff.handle))}
          {recipient && onAddAgent ? <option value={NEW_AGENT}>Add agent…</option> : null}
        </select>
      ) : null}
      {recipient && !solo ? (
        <Button type="button" variant="ghost" size="xs" tone="accent" onPress={() => draftFor(recipient.handle)}>
          {feedback ? handoff.shortened ? "Draft with excerpt" : "Draft with feedback" : "Ask for feedback…"}
        </Button>
      ) : onAddAgent ? (
        <Button type="button" variant="ghost" size="xs" tone="accent" onPress={onAddAgent}>Add agent</Button>
      ) : null}
      {solo ? (
        <Button type="button" variant="ghost" size="xs" className="min-w-0 max-w-full" onPress={() => draftFor(author.handle)}>
          <span className="truncate">Ask @{author.handle}…</span>
        </Button>
      ) : null}
      {handoff.savedLater ? <span>Saved later, possibly with newer edits.</span> : null}
    </>
  );
}

function AgentOptions({ menu, recipient, picker, partnerPicker, review, onReviewChange, addReply }: {
  menu: AgentMentionMenu;
  recipient: AgentRoute;
  picker: ReactNode;
  partnerPicker?: PartnerPicker;
  review?: AgentReview;
  onReviewChange: PreviewProps["onReviewChange"];
  addReply?: ReactNode;
}) {
  const id = useId();
  if (!menu.target) return null;
  return (
    <StudioPopover layout="menu" placement="top start" triggerRef={{ current: menu.target.anchor }}
      isOpen onOpenChange={open => { if (!open) menu.close(); }} className="w-72">
      <Dialog aria-label="Agent options" className="space-y-2 px-1 pb-1 text-sm outline-none [overflow-wrap:anywhere]">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">{picker ?? <strong>@{recipient.handle}</strong>}</div>
          <IconButton size="sm" variant="ghost" aria-label="Close agent options" onPress={menu.close}>
            <Xmark className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        <Text variant="caption" tone="muted">
          {recipient.provider ?? "Provider unavailable"}{recipient.backup ? " (backup)" : ""}
          {recipient.accountLabel ? ` · ${recipient.accountLabel}` : ""}
        </Text>
        {partnerPicker && (
          <div className="space-y-1">
            <label htmlFor={`${id}-partner`}>Ask for help if useful</label>
            <Select native size="sm" id={`${id}-partner`} aria-describedby={`${id}-partner-note`}
              selectClassName="pointer-coarse:min-h-11" value={partnerPicker.choice?.request.partnerId ?? ""}
              onChange={event => partnerPicker.choose(event.target.value)}>
              <option value="">No helper</option>
              {partnerPicker.partners.map(agent => <option key={agent.id} value={agent.id}>@{agent.handle}</option>)}
            </Select>
            <Text id={`${id}-partner-note`} variant="caption" tone="muted">
              Can edit a separate part of this task.
            </Text>
          </div>
        )}
        {review?.mode === "feedback" ? (
          <Button type="button" variant="text" size="xs" onPress={() => { menu.close(); onReviewChange?.(); }}>
            Switch to regular message
          </Button>
        ) : review ? <>
          <div>
            <Checkbox label="Read only" aria-describedby={`${id}-scope`} isSelected={review.mode === "review"}
              onChange={checked => onReviewChange?.({ ...review, mode: checked ? "review" : "request" })} />
            <Text id={`${id}-scope`} variant="caption" className="pl-6">Instafy won’t save edits from this turn.</Text>
          </div>
          <div>
            <Checkbox label="Require a different provider" aria-describedby={`${id}-provider`}
              isSelected={!!review.requireDifferentAi}
              onChange={requireDifferentAi => onReviewChange?.({ ...review, requireDifferentAi })} />
            <Text id={`${id}-provider`} variant="caption" className="pl-6">
              Otherwise the draft stays open.
            </Text>
          </div>
        </> : null}
        {addReply}
      </Dialog>
    </StudioPopover>
  );
}

export function AgentRoutePreview({
  selection, routes, draft, menu, partnerPicker, nextDraft, handoff, onDraft, onManage, onWait, disabled, canEdit, busy,
  reviewDraft, reviewRefusal, onReviewChange, onAddAgent, supportsReview = true,
}: PreviewProps) {
  // Only the unsent follow-up is persisted with the chat's draft. Undo is local.
  const [undo, setUndo] = useState<{ first: string; original: string } | null>(null);
  if (disabled || (!reviewDraft && draft.trimStart().startsWith("/"))) return null;
  if (supportsReview && handoff && !handoff.partial && (handoff.feedbackTo || handoff.revision) && canEdit && !busy &&
      !nextDraft && !draft.trim() && !reviewDraft) {
    return (
      <div data-testid="agent-route-preview" className={`mx-1 flex w-fit min-w-0 flex-wrap items-center gap-1 rounded-xl bg-slate-50 px-2 py-1 pointer-coarse:py-0 text-xs text-slate-700 dark:text-slate-200 ${DARK_PANEL_SOFT_BG_CLASS}`}>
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
  const repeated = steps.find((step) => step.repeatedTask);
  const guarded = guardedReview(reviewDraft);
  const split = canEdit && !nextDraft && !guarded ? splitAgentDraft(draft, steps) : null;
  const quote = reviewDraft ? handoff?.reply : handoff?.quoted;
  const handoffButton = canEdit && (!reviewDraft || reviewDraft.sourceMessageId === handoff?.id) && !multi && target && handoff && target !== handoff.handle &&
    draft.trim() && quote && !draft.includes(quote) && !busy;
  const canJoin = nextDraft && canEdit && undo?.first === draft;
  const canRestore = nextDraft && canEdit && !draft.trim();
  const showRoute = !!target && (sticky || !!draft.trim()) && !canRestore;
  const selected = menu?.target && routes.get(menu.target.handle);
  const leading = !multi && !!target && draft.match(/^@([a-z0-9_-]+)(?:\s|$)/i)?.[1]?.toLowerCase() === target;
  const picker = selected?.handle === target && leading && steps.length <= 1 && canEdit && (routes.size > 1 || onAddAgent) ? (
    <Select native size="sm" tone="ghost" fullWidth={false} className="inline-block max-w-full align-middle"
      selectClassName="field-sizing-content pl-0 font-semibold" aria-label="Change recipient"
      value={target} onChange={(event) => {
        menu?.close();
        if (event.target.value === NEW_AGENT) onAddAgent?.();
        else menu?.target?.edit({ recipient: event.target.value });
      }}>
      {reviewDraft
        ? Array.from(routes.values(), route => reviewerOption(route))
        : Array.from(routes.keys(), name => <option key={name} value={name}>@{name}</option>)}
      {onAddAgent ? <option value={NEW_AGENT}>Add agent…</option> : null}
    </Select>
  ) : null;
  const addReply = handoffButton ? (
    <Button type="button" variant="text" tone="accent" size="xs" onPress={() => {
      menu?.close();
      if (menu?.target) menu.target.edit({ quote });
      else onDraft(`${draft.trimEnd()}\n${quote}`, nextDraft);
    }}>
      Add @{handoff.handle}’s {handoff.shortened ? "excerpt" : "reply"}{handoff.revision && !reviewDraft ? " + saved version" : ""}
    </Button>
  ) : null;
  const options = selected && menu ? (
    <AgentOptions menu={menu} recipient={selected} picker={picker} onReviewChange={onReviewChange}
      partnerPicker={selected.handle === target ? partnerPicker : undefined}
      review={selected.handle === target && !multi ? reviewDraft : undefined}
      addReply={selected.handle === target ? addReply : undefined} />
  ) : null;
  // Only surface a routing decision that is not already clear from the tags.
  // Never strand a restricted draft when the user deletes its recipient.
  const missingRecipient = guarded && (!leading || !routes.has(target));
  const grouped = multi && (steps.some(step => step.dependent) || (steps[0] && draft.slice(0, steps[0].index).trim()));
  const helper = partnerPicker?.choice?.request.partnerHandle;
  if (!helper && !nextDraft && !sticky && !repeated && !warning && !grouped && !split && !reviewRefusal && !missingRecipient) {
    return options;
  }
  return <>
    {options}
    <div data-testid="agent-route-preview" className={`mx-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-slate-50 px-3 ${helper ? "w-fit" : "py-1"} text-xs text-slate-700 dark:text-slate-200 ${DARK_PANEL_SOFT_BG_CLASS}`}>
      {helper && (
        <Button type="button" variant="text" size="xs" className="min-h-6 min-w-0 max-w-full"
          aria-label={`Remove @${helper} as helper`} onPress={() => partnerPicker?.choose("")}>
          <span className="truncate">@{helper} can help</span><Xmark className="size-4 shrink-0" aria-hidden="true" />
        </Button>
      )}
      {showRoute && (sticky || grouped) ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 py-1" data-testid="agent-route-targets">
          {targetHandles.map((handle, i) => {
            const step = steps.find(entry => entry.handle === handle);
            return (
              <div className="break-all" key={handle}>
                {i ? <span>{step?.dependent && step.startsGroup ? "→ " : "+ "}</span> : null}
                {sticky && !reviewDraft && canEdit && routes.has(handle) ? (
                  <label>
                    To{" "}
                    <select className="max-w-40 cursor-pointer bg-transparent font-medium" aria-label="Send follow-up to"
                      value={handle} onChange={event => onDraft(`@${event.target.value} ${draft}`, nextDraft)}>
                      {Array.from(routes.keys(), name => <option key={name} value={name}>@{name}</option>)}
                    </select>
                  </label>
                ) : <strong className="break-all">@{handle}</strong>}
              </div>
            );
          })}
        </div>
      ) : null}
      {sticky && addReply}
      {missingRecipient && (
        <Button type="button" size="xs" variant="text" onPress={() => onReviewChange?.()}>Clear message options</Button>
      )}
      {reviewRefusal && <span role="alert" className="w-full py-1 text-amber-900 dark:text-amber-200">{reviewRefusal}</span>}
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
    </div>
  </>;
}
