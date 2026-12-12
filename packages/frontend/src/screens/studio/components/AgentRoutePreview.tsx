import { useState } from "react";
import { Button } from "../../../components/Button";
import { agentSteps } from "../../../conversations/agentHandoff";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
import { splitAgentDraft, type latestHandoff } from "./agentHandoffDraft";
import { routeWarning, type AgentRoute } from "./agentRoute";

type PreviewProps = {
  draft: string;
  selection: ResolvedPromptAgentSelection;
  routes: ReadonlyMap<string, AgentRoute>;
  handoff: ReturnType<typeof latestHandoff>;
  nextDraft?: string;
  onDraft: (value: string, nextDraft?: string) => void;
  onManage: (handle: string) => void;
  onWait?: () => void;
  disabled: boolean;
  canEdit: boolean;
  busy: boolean;
};

export function AgentRoutePreview({
  selection, routes, draft, nextDraft, handoff, onDraft, onManage, onWait, disabled, canEdit, busy,
}: PreviewProps) {
  // Only the unsent follow-up is persisted with the chat's draft. Undo is local.
  const [undo, setUndo] = useState<{ first: string; original: string } | null>(null);
  if (disabled || draft.trimStart().startsWith("/")) return null;
  const { targetHandles, explicitMentionedHandles, mentionedHandles } = selection;
  const target = targetHandles[0];
  const multi = targetHandles.length > 1;
  const sticky = !explicitMentionedHandles.length && !!mentionedHandles.length;
  const active = targetHandles.map((handle) => routes.get(handle)).filter((route): route is AgentRoute => !!route);
  const now = Date.now();
  const limited = active.find((route) => route.resetsAt && route.resetsAt > now);
  const warning = routeWarning(active, now);
  const steps = explicitMentionedHandles.length ? agentSteps(draft, explicitMentionedHandles) : [];
  const repeated = steps.find((step) => step.repeated);
  const split = canEdit && !nextDraft ? splitAgentDraft(draft, steps) : null;
  const handoffButton = canEdit && !multi && target && handoff && target !== handoff.handle &&
    draft.trim() && !draft.includes(handoff.quoted) && !busy;
  if (!nextDraft && !sticky && !repeated && !warning && !handoffButton && !(multi && draft.trim())) return null;
  const canJoin = nextDraft && canEdit && undo?.first === draft;
  const canRestore = nextDraft && canEdit && !draft.trim();
  const showRoute = !!target && (sticky || !!draft.trim()) && !canRestore;
  return (
    <div data-testid="agent-route-preview" className="mx-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-slate-50 px-3 py-1 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-200">
      {showRoute ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 py-1" data-testid="agent-route-targets">
          {targetHandles.map((handle, i) => {
            const route = routes.get(handle);
            const together = route?.engine && routes.get(targetHandles[i - 1] ?? "")?.engine && !steps[i]?.dependent;
            return (
              <span className="break-all" key={handle}>
                {i ? <span>{together ? "+ " : "→ "}</span> : null}
                {sticky && canEdit && routes.has(handle) ? (
                  <label>
                    To{" "}
                    <select className="max-w-40 cursor-pointer bg-transparent font-medium" aria-label="Send follow-up to"
                      value={handle} onChange={(event) => onDraft(`@${event.target.value} ${draft}`, nextDraft)}>
                      {Array.from(routes.keys(), (name) => <option key={name} value={name}>@{name}</option>)}
                    </select>
                  </label>
                ) : <strong>@{handle}</strong>}
                {route?.provider ? ` · ${route.provider}${route.backup ? " (backup)" : ""}` : null}
              </span>
            );
          })}
        </div>
      ) : null}
      {limited && warning && showRoute ? (
        <div className="flex flex-wrap items-center gap-x-2 text-amber-900 dark:text-amber-200">
          <span>{warning}</span>
          {onWait && !nextDraft ? <Button type="button" variant="text" size="xs" onPress={onWait}>Stash for later</Button> : null}
          <Button type="button" variant="text" size="xs" onPress={() => onManage(limited.handle)}>Change AI</Button>
        </div>
      ) : null}
      {repeated ? <span>@{repeated.handle} runs once. Send the next step separately.</span> :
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
          onPress={() => onDraft(`${draft.trimEnd()}\n${handoff.quoted}`, nextDraft)}>
          Add @{handoff.handle}’s {handoff.shortened ? "excerpt" : "reply"}{handoff.revision ? " + revision" : ""}
        </Button>
      ) : null}
    </div>
  );
}
