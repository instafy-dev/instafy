import { lazy, Suspense, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { SavedModelActionProps, SavedModelLinkProps } from "../frontendFeatureModule";
import { matchesPlacementScope, matchPlacementHint, parsePlacementCode } from "./placementCode";

const PlacementDialog = lazy(() => import("./PlacementDialog"));
const prefix = "#model-placement=";
type Request = { viewer: SavedModelActionProps; text: string };

// Older links have no tab hint. Only the active viewer can receive those.
// Match new links locally before asking the workspace about a single file.
async function receive(hint: string, tabs: SavedModelLinkProps, signal: AbortSignal): Promise<Request | null> {
  const { paths, activePath, conversationId, resolve } = tabs;
  const match = hint.split(".").length === 6
    ? activePath && paths.includes(activePath) && { path: activePath, text: hint }
    : await matchPlacementHint(hint, tabs, conversationId, paths);
  if (!match) return null;
  const code = parsePlacementCode(match.text);
  signal.throwIfAborted();
  const viewer = await resolve(match.path, signal);
  signal.throwIfAborted();
  if (viewer.blockedReason || !viewer.history || viewer.history.selectedRevision ||
      !await matchesPlacementScope({ ...viewer, liveBlobOid: viewer.history.liveBlobOid }, code)) return null;
  return { viewer, text: match.text };
}

/** One confirmation per chat link. Never switch tabs or invoke native AR. */
export default function PlacementReceiver({
  projectId, originId, conversationId, activePath, paths, resolve,
}: SavedModelLinkProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [request, setRequest] = useState<Request | null>(null);
  useEffect(() => {
    if (!location.hash.startsWith(prefix)) return;
    setRequest(null);
    const params = new URLSearchParams(location.search);
    if (params.get("projectId") !== projectId || params.get("conversationControllerId") !== conversationId) return;
    const controller = new AbortController();
    const tabs = { projectId, originId, conversationId, activePath, paths, resolve };
    void receive(location.hash.slice(prefix.length), tabs, controller.signal).then(result => {
      if (!result || controller.signal.aborted) return;
      setRequest(result);
      void navigate({ pathname: location.pathname, search: location.search, hash: "" },
        { replace: true, state: location.state });
    }).catch(() => { /* An expired link or inaccessible model cannot open a preview. */ });
    return () => controller.abort();
  }, [projectId, originId, conversationId, activePath, paths, resolve, navigate, location]);

  useEffect(() => {
    if (request && !paths.includes(request.viewer.path)) setRequest(null);
  }, [paths, request]);
  if (!request || !paths.includes(request.viewer.path)) return null;
  return <Suspense fallback={null}>
    <PlacementDialog key={request.text} viewer={request.viewer} request={request.text}
      conversation={conversationId} close={() => setRequest(null)} />
  </Suspense>;
}
