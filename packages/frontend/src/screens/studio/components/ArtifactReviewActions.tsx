import { useEffect, useRef, useState, type RefObject } from "react";
import { MenuTrigger } from "react-aria-components";
import { Download, Eye, MoreHoriz, MultiplePages, ViewColumns2 } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { LazyBoundary } from "../../../components/LazyBoundary";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { MenuItemContent } from "../../../components/MenuItemContent";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { StudioMenu, StudioMenuItem } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { useStatus } from "../../../status/useStatus";
import { useArtifactBeforePath } from "./useArtifactBeforePath";
import type { SavedArtifactReview } from "./savedArtifactReview";

// Key this control by review.key. A late response can never select a source
// for another turn. No model bytes are requested until the dialog opens.
export function CompareVersions({ review, cardRef, className, technical, openCurrent }: {
  review: SavedArtifactReview; cardRef: RefObject<HTMLElement | null>;
  className: string; technical: () => void; openCurrent: () => void;
}) {
  const { scope, provider } = review;
  const { beforePath, checking } = useArtifactBeforePath(review, cardRef);
  const [open, setOpen] = useState(false);

  if (!beforePath) return checking ? (
    <span role="status" className="instafy-status-sweep mx-1 text-xs font-medium sm:mx-4" data-sweep-text="Checking versions…">
      Checking versions…
    </span>
  ) : null;
  const { Comparison } = provider;
  return <>
    <button type="button" className={className} onClick={() => setOpen(true)}
      aria-haspopup="dialog" data-testid="chat-compare-versions">
      <ViewColumns2 className="hidden size-3.5 shrink-0 sm:block" aria-hidden />
      Compare versions
    </button>
    {open && <StudioDialogModal isOpen size="media" layout="editor" isDismissable onOpenChange={setOpen}
      dialogAriaLabel="Compare versions">
      <StudioDialogHeader title="Compare versions" description={scope.group.label}
        descriptionClassName="truncate" onClose={() => setOpen(false)} />
      <StudioDialogBody scrollable>
        <LazyBoundary loading={<LoadingStatus>Opening comparison…</LoadingStatus>}
          error={<p role="alert">Couldn’t open this comparison. You can still view the technical changes.</p>}>
          <Comparison {...scope} beforePath={beforePath} />
        </LazyBoundary>
      </StudioDialogBody>
      <StudioDialogFooter divider padding="default" className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onPress={() => { setOpen(false); technical(); }}>Technical changes</Button>
        <Button size="sm" variant="secondary" onPress={() => { setOpen(false); openCurrent(); }}
          aria-label={`Open current file · ${scope.group.primaryPath}`}>Open file</Button>
      </StudioDialogFooter>
    </StudioDialogModal>}
  </>;
}

export function ArtifactReviewMenu({ review, total, expanded, toggle, technical }: {
  review: SavedArtifactReview; total: number; expanded: boolean; toggle?: () => void; technical: () => void;
}) {
  const { showStatus } = useStatus();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => request.current?.abort(), []);
  const download = review.provider.download;
  async function save() {
    if (!download || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      await download({ ...review.scope, signal: controller.signal });
    } catch {
      if (!controller.signal.aborted) showStatus("Couldn’t download the saved version. Try again.", "warning", 3500);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }
  const files = total > 1 ? (expanded ? "Hide files" : `Show all ${total} files`)
    : (expanded ? "Hide file details" : "Show file details");
  return <MenuTrigger>
    <IconButton aria-label="More change actions" isPending={busy} data-testid="chat-change-more" variant="ghost" size="xs" radius="full" tone="muted">
      <MoreHoriz className="size-4" aria-hidden />
    </IconButton>
    <StudioPopover placement="bottom end" layout="menu">
      <StudioMenu aria-label="Change actions" onAction={id => {
        if (id === "files") toggle?.();
        if (id === "download") void save();
        if (id === "technical") technical();
      }}>
        {download && <StudioMenuItem id="download" textValue="Download saved file">
          <MenuItemContent start={<Download className="size-4" aria-hidden />}>Download saved file</MenuItemContent>
        </StudioMenuItem>}
        {toggle && <StudioMenuItem id="files" textValue={files} data-testid="chat-file-change-toggle-files">
          <MenuItemContent start={<MultiplePages className="size-4" aria-hidden />}>{files}</MenuItemContent>
        </StudioMenuItem>}
        <StudioMenuItem id="technical" textValue="View technical changes" data-testid="chat-file-change-review">
          <MenuItemContent start={<Eye className="size-4" aria-hidden />}>View technical changes</MenuItemContent>
        </StudioMenuItem>
      </StudioMenu>
    </StudioPopover>
  </MenuTrigger>;
}
