import { lazy, Suspense, useState } from "react";
import { PerspectiveView } from "iconoir-react";
import { Button } from "../../components/Button";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import type { Snapshot } from "./reviewAccess";
import type { Settings } from "./station";

const PerspectiveDialog = lazy(() => import("./PerspectiveDialog"));

type Props = {
  viewer: SavedModelActionProps;
  review?: { snapshot: Snapshot; settings: Pick<Settings, "orientation" | "scalePermille"> };
};

export function PerspectiveButton({ viewer, review }: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" variant="ghost" aria-label="Perspective" data-testid="model-perspective"
      title={viewer.blockedReason ?? "Preview from your viewpoint"} onPress={() => setOpen(true)}>
      <PerspectiveView aria-hidden="true" className="h-4 w-4" />
      <span className={review ? undefined : "max-lg:sr-only"}>Perspective</span>
    </Button>
    {open && <Suspense fallback={null}>
      <PerspectiveDialog viewer={viewer} review={review} close={() => setOpen(false)} />
    </Suspense>}
  </>;
}

export default function PerspectiveAction(viewer: SavedModelActionProps) {
  return <PerspectiveButton viewer={viewer} />;
}
