import { lazy, Suspense, useEffect, useState } from "react";
import { Printer as PrinterIcon } from "iconoir-react";
import { Button } from "../../components/Button";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import { findStation, type Printer } from "./station";

const PrintReviewDialog = lazy(() => import("./PrintReviewDialog"));

export default function PrintReviewAction(props: SavedModelActionProps) {
  const [printer, setPrinter] = useState<Printer | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) return;
    let active = true;
    async function discover() {
      const current = await findStation().catch(() => null);
      if (active) setPrinter(current);
    }
    void discover();
    window.addEventListener("focus", discover);
    return () => {
      active = false;
      window.removeEventListener("focus", discover);
    };
  }, [open]);

  if (!printer) return null;
  return <>
    <Button size="sm" variant="ghost" aria-label="Print review" data-testid="model-print-review"
      title={props.blockedReason ?? "Review a dry run"}
      onPress={() => setOpen(true)}>
      <PrinterIcon aria-hidden="true" className="h-4 w-4" />
      <span className="max-sm:sr-only">Print review</span>
    </Button>
    {open && <Suspense fallback={null}>
      <PrintReviewDialog {...props} printer={printer} close={() => setOpen(false)} />
    </Suspense>}
  </>;
}
