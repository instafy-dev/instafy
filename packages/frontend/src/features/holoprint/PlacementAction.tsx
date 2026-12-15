import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import { AugmentedReality } from "iconoir-react";
import { Button } from "../../components/Button";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import { ModelConversation } from "../modelActionRegistry";
import { matchesPlacementScope, parsePlacementCode } from "./placementCode";
import type { Provided } from "./placementReview";

const PlacementDialog = lazy(() => import("./PlacementDialog"));

type Props = { viewer: SavedModelActionProps; provided?: Provided };

// The regular Studio link handles authentication and restores the conversation.
// The fragment is a hint to show a confirmation. It can never launch native AR.
function IncomingPlacement({ viewer, receive }: {
  viewer: SavedModelActionProps; receive: (code: string) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const conversation = useContext(ModelConversation);
  const { history, projectId, originId, path, blockedReason } = viewer;
  useEffect(() => {
    if (!history || history.selectedRevision || blockedReason || !conversation ||
        !location.hash.startsWith("#model-placement=")) return;
    const params = new URLSearchParams(location.search);
    if (params.get("projectId") !== projectId || params.get("conversationControllerId") !== conversation) return;
    const text = location.hash.slice("#model-placement=".length);
    let active = true;
    async function check() {
      const code = parsePlacementCode(text);
      const scope = { projectId, originId, path, liveBlobOid: history!.liveBlobOid };
      if (await matchesPlacementScope(scope, code) && active) {
        receive(text);
        void navigate({ pathname: location.pathname, search: location.search, hash: "" },
          { replace: true, state: location.state });
      }
    }
    void check().catch(() => { /* Ignore malformed and expired links. */ });
    return () => { active = false; };
  }, [projectId, originId, path, history, blockedReason, conversation, receive, navigate, location]);
  return null;
}

export function PlacementButton({ viewer, provided }: Props) {
  const [request, setRequest] = useState<Provided | string | null>();
  const conversation = useContext(ModelConversation);
  const routed = useInRouterContext();
  const open = request !== undefined;
  return <>
    <Button size="sm" variant="ghost" aria-label="Preview at scale" data-testid="model-placement"
      title={viewer.blockedReason ?? "Preview at scale in AR"} onPress={() => setRequest(provided ?? null)}>
      <AugmentedReality aria-hidden className="size-4" />
      <span className={provided ? undefined : "max-lg:sr-only"}>AR</span>
    </Button>
    {!open && !provided && routed && <IncomingPlacement viewer={viewer} receive={setRequest} />}
    {open && <Suspense fallback={null}>
      <PlacementDialog viewer={viewer} request={request} conversation={conversation} close={() => setRequest(undefined)} />
    </Suspense>}
  </>;
}

export default function PlacementAction(viewer: SavedModelActionProps) {
  return <PlacementButton viewer={viewer} />;
}
