import { useId, useState } from "react";
import { Button } from "../../../components/Button";
import { AudienceChecklist, type AudiencePerson } from "./AudienceChecklist";
import { SearchInput } from "../../../components/SearchInput";

const MAX_GUESTS = 8;
export type PreviewSessionCandidate = AudiencePerson;

type Props = {
  candidates: readonly PreviewSessionCandidate[];
  isPrivateChat?: boolean;
  compact?: boolean;
  pending: boolean;
  startFailed?: boolean;
  onInvite: (inviteeUserIds: string[]) => void;
  testId?: string;
};

/** In a public chat candidates can include the whole space. Only a known
 * private chat small enough to invite in full starts with everyone selected. */
export function PreviewSessionAudience({ candidates, isPrivateChat, compact, pending, startFailed, onInvite,
  testId = "preview-session-invite" }: Props) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<string[] | null>(null);
  const [search, setSearch] = useState("");
  // Keep the chosen subset mounted across an unsuccessful start.
  if (pending && !startFailed && !compact) return <p role="status" data-testid="preview-session-starting">Starting group…</p>;
  if (!candidates.length) return null;
  const fits = candidates.length <= MAX_GUESTS;
  const direct = isPrivateChat === true && fits;
  const choosing = expanded || (!direct && !compact);
  const selected = candidates.filter(person => selection?.includes(person.userId) ?? direct);
  const ids = selected.map(person => person.userId);
  const all = selected.length === candidates.length;
  const names = selected.map(person => person.name).join(", ");
  const query = search.trim().toLocaleLowerCase();
  const matches = !fits && query ? candidates.filter(person => person.name.toLocaleLowerCase().includes(query)) : candidates;
  const start = ids.length === 0 ? "Start group" : ids.length === 1 ? "Start with " + names
    : direct && all ? "Start with this chat" : `Start with ${ids.length} people`;
  const summary = ids.length ? `${ids.length} ${ids.length === 1 ? "guest" : "guests"} · ${names}` : "Choose people to invite";

  return <div className="flex min-w-0 flex-col gap-1.5 text-sm">
    {compact && !direct && !expanded && <Button preset="inline" className="min-h-11" variant="primary"
      data-testid={testId + "-choose"} aria-expanded={false} isDisabled={pending}
      onPress={() => setExpanded(true)}>Start group</Button>}
    {direct && (candidates.length > 1 || selection !== null) && <div className="flex items-center justify-between gap-2">
      <span id={id + "-guests"} className="min-w-0 [overflow-wrap:anywhere]" aria-live="polite">{summary}</span>
      <Button preset="inline" className="shrink-0" variant="ghost" tone="accent" isDisabled={pending}
        aria-expanded={expanded} data-testid={testId + "-choose"} onPress={() => setExpanded(!expanded)}>
        {expanded ? "Hide list" : "Change"}
      </Button>
    </div>}
    {choosing && <fieldset className="min-w-0">
      <legend className="sr-only">Choose people to invite</legend>
      {!fits && <SearchInput id={id + "-search"} label="Find people" placeholder="Find people"
        value={search} disabled={pending} onChange={event => setSearch(event.currentTarget.value)} />}
      <div className="flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
        {compact && !direct && <Button preset="inline" variant="ghost" data-testid={testId + "-choose"}
          aria-expanded={expanded} isDisabled={pending} onPress={() => {
            setExpanded(false);
            setSelection(null);
            setSearch("");
          }}>Cancel</Button>}
        {(!fits || !compact || direct) && <span aria-live="polite">
          {fits ? "Choose people to invite" : `${ids.length} of ${MAX_GUESTS} guests selected`}
        </span>}
        {fits && candidates.length > 1 && <Button preset="inline" variant="ghost" tone="accent"
          data-testid={testId + "-all"} isDisabled={pending}
          onPress={() => setSelection(all ? [] : candidates.map(person => person.userId))}>
          {all ? "Clear all" : "Select all"}
        </Button>}
      </div>
      <div className="max-h-52 overflow-y-auto overscroll-contain px-1 py-1 [overflow-wrap:anywhere]">
        <AudienceChecklist people={matches} selected={selected} limit={MAX_GUESTS} disabled={pending}
          onChange={next => setSelection(next.map(person => person.userId))} />
        {!matches.length && <p role="status">No matching people</p>}
      </div>
      {/* Keep the action in place while selecting. Only a filtered or scrollable
          list needs a second visible summary of names. */}
      {!direct && ids.length > 1 && <p id={id + "-guests"} aria-live="polite"
        className={candidates.length <= 4 ? "sr-only" : "max-h-12 overflow-y-auto [overflow-wrap:anywhere]"}>{summary}</p>}
    </fieldset>}
    {(direct || choosing) && <>
      <Button key={ids.join(",")} preset={compact ? "inline" : "form"} className="min-h-11" data-testid={testId} variant="primary"
        aria-describedby={ids.length > 1 ? id + "-guests " + id : id}
        isDisabled={pending || !ids.length || ids.length > MAX_GUESTS} onPress={() => onInvite(ids)}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{start}</span>
      </Button>
      <p id={id} className="text-center text-xs text-slate-600 dark:text-slate-300">Starting a group won’t share your location.</p>
    </>}
  </div>;
}
