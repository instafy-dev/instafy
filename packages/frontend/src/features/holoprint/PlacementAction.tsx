import { lazy, Suspense, useContext, useState } from "react";
import { AugmentedReality } from "iconoir-react";
import { Button } from "../../components/Button";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import { ModelConversation } from "../modelActionRegistry";
import type { Provided } from "./placementReview";

const PlacementDialog = lazy(() => import("./PlacementDialog"));

type Props = { viewer: SavedModelActionProps; provided?: Provided };

export function PlacementButton({ viewer, provided }: Props) {
  const [request, setRequest] = useState<Provided | null>();
  const conversation = useContext(ModelConversation);
  const open = request !== undefined;
  return <>
    <Button size="sm" variant="ghost" aria-label="Preview at scale" data-testid="model-placement"
      title={viewer.blockedReason ?? "Preview at scale in AR"} onPress={() => setRequest(provided ?? null)}>
      <AugmentedReality aria-hidden className="size-4" />
      <span className={provided ? undefined : "max-lg:sr-only"}>AR</span>
    </Button>
    {open && <Suspense fallback={null}>
      <PlacementDialog viewer={viewer} request={request} conversation={conversation} close={() => setRequest(undefined)} />
    </Suspense>}
  </>;
}

export default function PlacementAction(viewer: SavedModelActionProps) {
  return <PlacementButton viewer={viewer} />;
}
