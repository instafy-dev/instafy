import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { controllerClient } from "../../sdk/instafy";
import { startGatedInterval } from "../../runtime/pollingGate";
import type { ActivityItem, ListMyActivityResult } from "../../services/runtimeController/activity";
import {
  PROJECT_ACCESS_REFRESH_EVENT,
  type ProjectAccessRefreshEventDetail,
} from "../../projects/projectAccessEvents";

const ACTIVITY_POLL_MS = 20_000;
const CATCH_UP_MAX_PAGES = 4;
// The controller's largest page (`MAX_LIMIT` in activity.rs).
const CATCH_UP_PAGE_SIZE = 200;
// Home lists one row per chat, from the chat's newest ledger row, and a
// message writes about five rows (each part's reply and run end). A first page
// of two rows per listed chat reached back about ten messages: in a local test
// (Nov 6), 49 rows came after a chat's Stop before Home was opened, so the
// Stop's row was the 50th, past the first page, and Home listed that chat from
// its reply notification alone, with no "Stopped". The first page is the
// controller's largest, which reaches about 40 messages back.
const FIRST_PAGE_SIZE = CATCH_UP_PAGE_SIZE;

function numericCursor(value: string | null): bigint | null {
  try {
    return value === null ? null : BigInt(value);
  } catch {
    return null;
  }
}

function newestActivityId(items: ActivityItem[]): string | null {
  let newest: bigint | null = null;
  for (const item of items) {
    const id = numericCursor(item.id);
    if (id !== null && (newest === null || id > newest)) newest = id;
  }
  return newest?.toString() ?? null;
}

function mergeActivity(current: ActivityItem[], incoming: ActivityItem[]): ActivityItem[] {
  // Catch-up overlaps earlier pages. Refresh repeated rows as their run,
  // unread state and conversation title may have changed on the controller.
  const merged = new Map(current.map((item) => [item.id, item]));
  incoming.forEach((item) => merged.set(item.id, item));
  return [...merged.values()].sort((a, b) => {
    const left = numericCursor(a.id);
    const right = numericCursor(b.id);
    return left === null || right === null || left === right ? 0 : left > right ? -1 : 1;
  });
}

/**
 * A run that ends with nothing to tell (its agent declined, or a quiet
 * automation found nothing) is no news, but Home may have shown it at work.
 * The controller drops the started row of a run that is over, and polling only
 * adds rows, so its `run.quiet` row takes the cached one away. It is listed
 * nowhere itself, and only moves the cursor on.
 */
function withoutQuietRuns(items: ActivityItem[]): ActivityItem[] {
  const quiet = new Set(items.flatMap((item) => (item.kind === "run.quiet" && item.run ? [item.run.id] : [])));
  if (quiet.size === 0) return items;
  return items.filter((item) => item.kind !== "run.quiet"
    && !(item.kind === "run.started" && item.run && quiet.has(item.run.id)));
}

interface ActivityState {
  viewerUserId: string | null;
  activityItems: ActivityItem[];
  activityLoading: boolean;
  activityLoadingMore: boolean;
  activityHasMore: boolean;
  activityError: string | null;
  activityPages: number;
  serverLastSeenEventId: string | null;
}

function initialState(viewerUserId: string | null): ActivityState {
  return {
    viewerUserId,
    activityItems: [],
    activityLoading: viewerUserId !== null,
    activityLoadingMore: false,
    activityHasMore: false,
    activityError: null,
    activityPages: 0,
    serverLastSeenEventId: null,
  };
}

/** One Home visit's ledger and previous-visit cut, isolated to the signed-in user. */
export function useHomeActivity(viewerUserId: string | null, pageSize = 24, markSeen = true, restorePages = 1) {
  const [state, setState] = useState(() => initialState(viewerUserId));
  const actionsRef = useRef<{
    viewerUserId: string;
    loadMore: () => Promise<boolean>;
    retry: () => Promise<boolean>;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let snapshot = initialState(viewerUserId);
    let initialized = false;
    let firstLoading = false;
    let polling = false;
    let nextBefore: string | null = null;
    let seenAdvancedTo: bigint | null = null;
    let catchUp: { before: string; boundary: bigint } | null = null;
    let failedRequest: "first" | "more" | "poll" | null = null;
    setState(snapshot);
    if (!viewerUserId) {
      actionsRef.current = null;
      return;
    }

    const update = (patch: Partial<ActivityState>) => {
      if (cancelled) return;
      snapshot = { ...snapshot, ...patch };
      setState(snapshot);
    };
    const advanceSeen = () => {
      if (!markSeen) return;
      const newest = numericCursor(newestActivityId(snapshot.activityItems));
      if (newest === null || (seenAdvancedTo !== null && newest <= seenAdvancedTo)) return;
      seenAdvancedTo = newest;
      void controllerClient.activity.markSeen({ lastSeenEventId: newest.toString() })
        .then((result) => {
          if (!cancelled && !result.success && seenAdvancedTo === newest) seenAdvancedTo = null;
        })
        .catch(() => {
          if (!cancelled && seenAdvancedTo === newest) seenAdvancedTo = null;
        });
    };
    const mergePage = (result: ListMyActivityResult) => {
      if (result.items?.length) {
        update({ activityItems: mergeActivity(snapshot.activityItems, result.items) });
      }
      advanceSeen();
    };
    const recordError = (error: unknown, request: "first" | "more" | "poll") => {
      failedRequest = request;
      update({ activityError: error instanceof Error ? error.message : String(error) });
    };
    const clearError = (request: "first" | "more" | "poll") => {
      if (failedRequest !== request) return;
      failedRequest = null;
      update({ activityError: null });
    };
    const loadFirstPage = async (): Promise<boolean> => {
      if (cancelled || firstLoading) return false;
      firstLoading = true;
      update({ activityLoading: true, activityError: null });
      try {
        const result = await controllerClient.activity.list({ limit: FIRST_PAGE_SIZE });
        if (cancelled) return false;
        if (!result.success) {
          recordError(result.error ?? "Unable to load activity.", "first");
          return false;
        }
        initialized = true;
        nextBefore = result.nextBefore ?? null;
        update({
          activityItems: mergeActivity([], result.items ?? []),
          activityPages: 1,
          activityHasMore: result.hasMore === true && nextBefore !== null,
          // Freeze this visit's divider even when polling advances the server marker.
          serverLastSeenEventId: result.lastSeenEventId ?? null,
        });
        advanceSeen();
        clearError("first");
        return true;
      } catch (error) {
        recordError(error, "first");
        return false;
      } finally {
        firstLoading = false;
        update({ activityLoading: false });
      }
    };

    const loadMore = async (): Promise<boolean> => {
      if (cancelled || snapshot.activityLoadingMore || firstLoading) return false;
      if (!initialized) return loadFirstPage();
      if (!snapshot.activityHasMore || !nextBefore) return false;
      const before = nextBefore;
      // Paging history does not recover an interrupted refresh. Keep that
      // error (and its Retry action) until the missing catch-up succeeds.
      update({ activityLoadingMore: true });
      try {
        const result = await controllerClient.activity.list({ before, limit: pageSize });
        if (cancelled) return false;
        if (!result.success) {
          recordError(result.error ?? "Unable to load older activity.", "more");
          return false;
        }
        nextBefore = result.nextBefore ?? null;
        mergePage(result);
        update({ activityHasMore: result.hasMore === true && nextBefore !== null && nextBefore !== before, activityPages: snapshot.activityPages + 1 });
        clearError("more");
        return true;
      } catch (error) {
        recordError(error, "more");
        return false;
      } finally {
        update({ activityLoadingMore: false });
      }
    };

    const poll = async (): Promise<boolean> => {
      if (cancelled || polling || firstLoading) return false;
      if (!initialized) return loadFirstPage();
      polling = true;
      try {
        const boundary = catchUp?.boundary ?? numericCursor(newestActivityId(snapshot.activityItems));
        let before = catchUp?.before;
        for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
          const result = await controllerClient.activity.list(
            before ? { before, limit: CATCH_UP_PAGE_SIZE }
              : boundary !== null ? { since: boundary.toString(), limit: CATCH_UP_PAGE_SIZE }
                : { limit: FIRST_PAGE_SIZE },
          );
          if (cancelled) return false;
          if (!result.success) {
            recordError(result.error ?? "Unable to refresh activity.", "poll");
            return false;
          }
          mergePage(result);
          if (boundary === null) {
            nextBefore = result.nextBefore ?? null;
            const activityHasMore = result.hasMore === true && nextBefore !== null;
            if (activityHasMore !== snapshot.activityHasMore) update({ activityHasMore });
          }
          const cursor = numericCursor(result.nextBefore ?? null);
          // Both API modes return newest first. Stop at our old newest row,
          // rather than wandering into history because the API includes overlap.
          // Retain an unfinished gap across ticks; moving straight to the new
          // newest cursor after the page budget would permanently skip rows.
          if (boundary === null || !result.hasMore || cursor === null || cursor <= boundary
            || result.nextBefore === before || (result.items ?? []).length === 0) {
            catchUp = null;
            clearError("poll");
            return true;
          }
          before = result.nextBefore!;
          catchUp = { before, boundary };
        }
        clearError("poll");
        return true;
      } catch (error) {
        recordError(error, "poll");
        return false;
      } finally {
        polling = false;
      }
    };

    actionsRef.current = {
      viewerUserId,
      loadMore,
      retry: () => failedRequest === "more" ? loadMore() : poll(),
    };
    // Re-read the same number of authorized pages when returning to a Home
    // visit. Retain coordinates, never cached activity or credentials.
    void (async () => {
      if (!(await loadFirstPage())) return;
      while (!cancelled && snapshot.activityPages < restorePages && snapshot.activityHasMore) {
        if (!(await loadMore())) break;
      }
    })();
    // Keep the live cadence for someone watching a run without touching the
    // screen. A hidden Home or Team page can catch up from its cursor on wake.
    const timer = startGatedInterval(() => { void poll(); }, ACTIVITY_POLL_MS, { idleMs: ACTIVITY_POLL_MS });
    // Polling only adds rows, so a deleted space's rows would stay until
    // Home remounts, and opening one would lead into a space that is gone.
    // A deleted team's rows go too, for a tab that missed its spaces' notices.
    const dropDeletedSpace = (event: Event) => {
      const detail = (event as CustomEvent<ProjectAccessRefreshEventDetail>).detail;
      const deletedProjectId = detail?.deletedProjectId;
      const deletedOrgId = detail?.deletedOrgId;
      if (!deletedProjectId && !deletedOrgId) return;
      const activityItems = snapshot.activityItems.filter((item) =>
        !(deletedProjectId && item.project?.id === deletedProjectId) && !(deletedOrgId && item.org?.id === deletedOrgId));
      if (activityItems.length !== snapshot.activityItems.length) update({ activityItems });
    };
    window.addEventListener(PROJECT_ACCESS_REFRESH_EVENT, dropDeletedSpace);
    return () => {
      cancelled = true;
      actionsRef.current = null;
      timer.stop();
      window.removeEventListener(PROJECT_ACCESS_REFRESH_EVENT, dropDeletedSpace);
    };
  }, [markSeen, pageSize, restorePages, viewerUserId]);

  const loadMoreActivity = useCallback(() => {
    const actions = actionsRef.current;
    return actions?.viewerUserId === viewerUserId ? actions.loadMore() : Promise.resolve(false);
  }, [viewerUserId]);
  const retryActivity = useCallback(() => {
    const actions = actionsRef.current;
    return actions?.viewerUserId === viewerUserId ? actions.retry() : Promise.resolve(false);
  }, [viewerUserId]);

  // Do not expose the previous user's rows during the render before effect cleanup.
  const current = state.viewerUserId === viewerUserId ? state : initialState(viewerUserId);
  const activityItems = useMemo(() => withoutQuietRuns(current.activityItems), [current.activityItems]);
  return { ...current, activityItems, loadMoreActivity, retryActivity };
}
