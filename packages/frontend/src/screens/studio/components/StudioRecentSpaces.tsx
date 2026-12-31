import { useEffect, useId, useState, type RefObject } from "react";
import { DialogTrigger, Heading } from "react-aria-components";
import { Check, Folder, Link, Plus } from "iconoir-react";
import { AttentionBadge } from "../../../components/AttentionBadge";
import { Button } from "../../../components/Button";
import { ControlChevron } from "../../../components/ControlChevron";
import { OctoMark } from "../../../components/OctoMark";
import { SpaceIdentity } from "../../../components/SpaceIdentity";
import { SearchInput } from "../../../components/SearchInput";
import { StudioDialogPopover } from "../../../components/aria/StudioPopover";
import { DARK_FLOATING_SELECTION_CLASS } from "../../../theme/darkSurfaces";
import type { ProjectRecencyMap } from "../../../projects/projectRecency";
import { spaceDisplayName } from "../../../projects/spaceName";
import { unreadUpdatesDescription as unreadDescription } from "../homeUpdateLabels";

export const SIDEBAR_RECENT_SPACE_LIMIT = 6;

export interface RecentSpace {
  id: string;
  name: string;
  isPersonalHome?: boolean;
  icon?: string | null;
  color?: string | null;
  avatarUrl?: string | null;
}

const spaceName = (space: RecentSpace) => spaceDisplayName(space.name);
const compareSpaceNames = (a: RecentSpace, b: RecentSpace) =>
  spaceName(a).localeCompare(spaceName(b)) || a.id.localeCompare(b.id);

/** Recency selects the shortcuts; alphabetical order keeps their positions predictable. */
export function selectRecentSpaces(
  spaces: readonly RecentSpace[],
  recency: Readonly<ProjectRecencyMap>,
  activeProjectId: string | null,
): RecentSpace[] {
  const visitedAt = (id: string) => {
    const at = recency[id];
    return Number.isFinite(at) && at > 0 ? at : 0;
  };
  return spaces
    .filter((space) => space.id === activeProjectId || visitedAt(space.id) > 0)
    .sort((a, b) => Number(b.id === activeProjectId) - Number(a.id === activeProjectId)
      || visitedAt(b.id) - visitedAt(a.id)
      || compareSpaceNames(a, b))
    .slice(0, SIDEBAR_RECENT_SPACE_LIMIT)
    .sort(compareSpaceNames);
}


export interface StudioRecentSpacesProps {
  spaces: readonly RecentSpace[];
  teamName?: string;
  recency: Readonly<ProjectRecencyMap>;
  activeProjectId: string | null;
  attentionCounts?: Readonly<Record<string, number>>;
  onSelectSpace: (id: string) => void;
  onBrowseAll: () => void;
  onBrowseTeams?: () => void;
  onManageConnections?: () => void;
  /** Opens the "Create a new space" dialog; the last item of the list when given. */
  onNewSpace?: () => void;
  collapsed: boolean;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  rowClassName: string;
  iconClassName: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  presentation?: "inline" | "path";
  /** Show the name and any chosen artwork. Per-space counts stay in the menu. */
  compactPath?: "drawer" | "sheet";
}

export function StudioRecentSpaces({
  spaces,
  teamName,
  recency,
  activeProjectId,
  attentionCounts,
  onSelectSpace,
  onBrowseAll,
  onBrowseTeams,
  onManageConnections,
  onNewSpace,
  collapsed,
  expanded,
  onExpandedChange,
  rowClassName,
  iconClassName,
  triggerRef,
  presentation = "inline",
  compactPath,
}: StudioRecentSpacesProps) {
  const listId = useId();
  const searchId = useId();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    // Width changes move the anchor; external project changes replace its context.
    setPopoverOpen(false);
  }, [collapsed, activeProjectId, presentation]);
  const pathPresentation = presentation === "path" && !collapsed;
  const usePopover = collapsed || pathPresentation;
  const currentSpace = spaces.find((space) => space.id === activeProjectId);
  const attentionFor = (id: string) => {
    const count = attentionCounts?.[id] ?? 0;
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  };
  const currentAttention = currentSpace && !(pathPresentation && compactPath) ? attentionFor(currentSpace.id) : 0;
  const triggerLabel = [
    currentSpace ? `Choose space: ${spaceName(currentSpace)}` : "Choose space",
    currentAttention > 0 ? unreadDescription(currentAttention) : null,
  ].filter(Boolean).join(", ");
  const spacesLabel = currentSpace?.isPersonalHome ? "Personal Home" : teamName ? `Spaces in ${teamName}` : "Spaces";
  const showSearch = usePopover && spaces.length > SIDEBAR_RECENT_SPACE_LIMIT;
  const normalizedQuery = showSearch ? query.trim().toLocaleLowerCase() : "";
  // Breadcrumbs are space switchers, including on a browser with no visit history.
  // The expanded sidebar keeps its bounded recent shortcuts.
  const visibleSpaces = usePopover
    ? [...spaces].sort(compareSpaceNames)
      .filter((space) => spaceName(space).toLocaleLowerCase().includes(normalizedQuery))
    : selectRecentSpaces(spaces, recency, activeProjectId);

  const recentList = (
    <div id={listId} data-testid="sidebar-recent-spaces-list">
      {showSearch ? <div className="mb-2 px-1">
        <SearchInput id={searchId} label="Find a space" placeholder="Find a space"
          inputTestId="sidebar-space-search" value={query} onChange={event => setQuery(event.target.value)} />
      </div> : null}
      {currentSpace?.isPersonalHome ? null : visibleSpaces.length > 0 ? (
        <ul aria-label={usePopover ? spacesLabel : "Recent spaces"} className="flex flex-col gap-1">
          {visibleSpaces.map((space) => {
            const selected = space.id === activeProjectId;
            const name = spaceName(space);
            const attention = attentionFor(space.id);
            const details = [name, selected ? "Current" : null, attention > 0 ? unreadDescription(attention) : null].filter(Boolean);
            return (
              <li key={space.id} className="min-w-0">
                <Button
                  variant="ghost"
                  size="sm"
                  radius="lg"
                  fullWidth
                  data-testid={`sidebar-recent-space-${space.id}`}
                  aria-label={details.join(", ")}
                  aria-current={selected ? "page" : undefined}
                  title={details.join(" · ")}
                  onPress={() => {
                    setPopoverOpen(false);
                    onSelectSpace(space.id);
                  }}
                  className={`min-h-11 min-w-0 !justify-start gap-2.5 text-left focus-visible:ring-offset-0 data-[pressed]:!translate-y-0 data-[pressed]:!scale-100 aria-[current=page]:bg-slate-100 ${DARK_FLOATING_SELECTION_CLASS}`}
                >
                  <SpaceIdentity name={name} icon={space.icon} color={space.color} avatarUrl={space.avatarUrl} className="!h-7 !w-7 shrink-0 !rounded-md !text-sm" />
                  <span className={`min-w-0 flex-1 truncate text-sm ${selected ? "font-medium text-slate-900 dark:text-slate-100" : "font-normal text-slate-700 dark:text-slate-300"}`}>{name}</span>
                  <AttentionBadge count={attention} aria-hidden testId={`sidebar-recent-space-attention-${space.id}`}
                    title={unreadDescription(attention)} className="shrink-0" />
                  <span aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-600 dark:text-slate-300">
                    {selected ? <Check className="h-4 w-4" /> : null}
                  </span>
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-2.5 py-3 text-xs text-slate-500 dark:text-slate-400">
          {normalizedQuery ? "No spaces match your search." : usePopover ? "No spaces in this team." : "No recent spaces in this team."}
        </p>
      )}
      {[
        { id: "sidebar-browse-all-spaces", label: "Browse all spaces", action: onBrowseAll },
        { id: "sidebar-browse-teams", label: "Browse teams", action: onBrowseTeams },
      ].map(({ id, label, action }) => action && (
        <Button key={id} variant="ghost" size="sm" radius="lg" fullWidth data-testid={id}
          className="mt-1 min-h-9 px-2.5 text-left focus-visible:ring-offset-0"
          onPress={() => { setPopoverOpen(false); action(); }}>
          <span className="flex w-full min-w-0 items-center justify-between gap-2 text-sm font-normal text-slate-600 dark:text-slate-400">
            <span className="truncate">{label}</span>
            <ControlChevron direction="right" />
          </span>
        </Button>
      ))}
      {onManageConnections && currentSpace ? (
        <Button variant="ghost" size="sm" radius="lg" fullWidth
          data-testid="sidebar-space-connections"
          className="min-h-11 !justify-start gap-2 px-2.5 text-sm font-normal text-slate-600 dark:text-slate-400"
          onPress={() => {
            setPopoverOpen(false);
            onManageConnections();
          }}>
          <Link className="h-4 w-4 shrink-0" aria-hidden="true" />
          Connected spaces
        </Button>
      ) : null}
      {onNewSpace ? (
        <Button
          variant="ghost"
          size="sm"
          radius="lg"
          fullWidth
          data-testid="sidebar-recent-spaces-new"
          className="min-h-9 px-2.5 text-left focus-visible:ring-offset-0"
          onPress={() => {
            setPopoverOpen(false);
            onNewSpace();
          }}
        >
          <span className="flex w-full min-w-0 items-center gap-2 text-sm font-normal text-slate-600 dark:text-slate-400">
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate">New space</span>
          </span>
        </Button>
      ) : null}
    </div>
  );

  const trigger = (
    <Button
      ref={triggerRef}
      variant="ghost"
      size="sm"
      radius="lg"
      fullWidth={!pathPresentation}
      data-testid="sidebar-space-button"
      aria-label={triggerLabel}
      title={triggerLabel}
      aria-haspopup={usePopover ? "dialog" : undefined}
      aria-expanded={usePopover ? popoverOpen : expanded}
      aria-controls={!usePopover && expanded ? listId : undefined}
      onPress={usePopover ? undefined : () => onExpandedChange(!expanded)}
      className={`${pathPresentation ? "studio-breadcrumb-trigger" : ""} group/item relative min-w-0 py-1.5 transition focus-visible:ring-offset-0 data-[pressed]:!translate-y-0 data-[pressed]:!scale-100 ${rowClassName}`}
    >
      {compactPath === "drawer" && currentSpace?.isPersonalHome ? (
        <OctoMark className="size-6 shrink-0 text-brand-ink dark:text-brand-paper" />
      ) : pathPresentation && currentSpace ? <SpaceIdentity
        name={spaceName(currentSpace)} icon={currentSpace.icon} color={currentSpace.color} avatarUrl={currentSpace.avatarUrl}
        showInitial={!compactPath && !currentSpace.isPersonalHome} className="!h-5 !w-5 !rounded-md !text-xs"
      /> : null}
      {!pathPresentation ? <span className={`relative ${iconClassName}`}>
        {currentSpace ? <SpaceIdentity name={spaceName(currentSpace)} icon={currentSpace.icon} color={currentSpace.color} avatarUrl={currentSpace.avatarUrl}
          />
          : <Folder className="h-5 w-5" aria-hidden="true" />}
        <AttentionBadge count={currentAttention} aria-hidden testId="sidebar-current-space-attention"
          title={unreadDescription(currentAttention)} className="absolute -right-1 -top-1" />
      </span> : null}
      {pathPresentation && currentAttention > 0 ? <AttentionBadge count={currentAttention} aria-hidden testId="sidebar-current-space-attention"
        title={unreadDescription(currentAttention)} className="absolute -right-1 -top-1" /> : null}
      {!collapsed ? (
        <span className={`flex min-w-0 flex-1 items-center text-sm ${pathPresentation ? "justify-start gap-1 font-semibold" : "justify-between gap-2 font-medium"}`}>
          <span className="truncate">{currentSpace ? spaceName(currentSpace) : "Choose space"}</span>
          <ControlChevron direction={usePopover || expanded ? "down" : "right"} />
        </span>
      ) : null}
    </Button>
  );

  if (usePopover) {
    return (
      <DialogTrigger isOpen={popoverOpen} onOpenChange={open => { setQuery(""); setPopoverOpen(open); }}>
        {trigger}
        <StudioDialogPopover
          placement={!pathPresentation ? "right top" : compactPath === "sheet" ? "top" : "bottom start"}
          layout="menu"
          joinTrigger
          className="w-72 max-h-[min(32rem,calc(100dvh-2rem))]"
          data-testid="sidebar-recent-spaces-popover"
        >
          <div className="mb-2 px-2.5 py-1">
            <Heading slot="title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">{spacesLabel}</Heading>
          </div>
          {recentList}
        </StudioDialogPopover>
      </DialogTrigger>
    );
  }

  return (
    <>
      {trigger}
      {expanded ? <div className="px-1 py-2">{recentList}</div> : null}
    </>
  );
}
