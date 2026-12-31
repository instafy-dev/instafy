import { Capacitor } from "@capacitor/core";
import { memo, useRef, useState, type ReactNode } from "react";
import { useMobileSidebarViewport } from "./useMobileSidebarViewport";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { DARK_RAIL_SURFACE_CLASS } from "../../../theme/darkSurfaces";
import { Button } from "../../../components/Button";
import { NavArrowDown } from "iconoir-react";
import "./StudioMobileSidebarOverlay.css";

type SidebarProps = {
  isOpen?: boolean;
  children: ReactNode;
  contextBar?: ReactNode;
  onClose: () => void;
  presentation?: "side" | "bottom";
  pickerSize?: { count?: number; filter: boolean };
  showCloseFooter?: boolean;
};

// Let React Aria finish the exit before unmounting the panel. Keep the
// shell’s status bar inset fixed so the chat underneath stays in place.
export function StudioMobileSidebarOverlay(props: SidebarProps) {
  return (
    <ModalOverlay
      isOpen={props.isOpen ?? true}
      onOpenChange={(open) => { if (!open) props.onClose(); }}
      isDismissable
      className="studio-sidebar-backdrop fixed inset-0 z-[70] bg-slate-900/30 backdrop-blur-sm"
      data-testid="mobile-sidebar-overlay"
    >
      <SidebarPanel {...props} />
    </ModalOverlay>
  );
}

const SidebarPanel = memo(function SidebarPanel({
  children,
  contextBar,
  onClose,
  presentation = "side",
  pickerSize,
  showCloseFooter = true,
}: SidebarProps) {
  const bottomSheet = presentation === "bottom";
  const picker = bottomSheet && !showCloseFooter;
  // Freeze the opening height so a late login or a filter can't move a tap target.
  const [openingRows] = useState(() => Math.max(1, Math.min(5, pickerSize?.count ?? 5)));
  const [expanded, setExpanded] = useState(false);
  const { controlsRef, style, sheetStyle } = useMobileSidebarViewport();
  const dragOrigin = useRef<{ id: number; y: number } | null>(null);
  const suppressHandleClick = useRef(false);
  const [dragOffset, setDragOffset] = useState(0);
  const Handle = showCloseFooter ? "div" : "button";
  // Handle, actions, list inset and context bar total 10rem plus two dividers.
  const controlsHeight = `calc(${pickerSize?.filter ? 13.25 : 10}rem + 2px + var(--instafy-safe-area-inset-bottom))`;
  const expandedRows = Math.max(openingRows, Math.min(10, pickerSize?.count ?? 8));
  const listHeight = expanded ? `${expandedRows * 3}rem`
    : `min(${expandedRows * 3}rem, ${openingRows * 3}rem + ${Math.max(0, -dragOffset)}px)`;

  return (
      <Modal
        className={`${picker ? "studio-chat-sheet" : ""} ${bottomSheet
          ? "absolute inset-x-0 bottom-0 mx-auto h-[min(36rem,78dvh)] w-full max-w-lg overflow-hidden rounded-t-[1.75rem] border border-b-0 border-slate-200/70 shadow-2xl"
          : "absolute inset-y-0 left-0 max-w-[calc(100vw-2rem)] border-r border-slate-200/70"} bg-slate-50 outline-none ${DARK_RAIL_SURFACE_CLASS}`}
        data-testid="mobile-sidebar-surface"
        data-presentation={presentation}
        data-slide={!bottomSheet && Capacitor.getPlatform() === "ios" || undefined}
        style={bottomSheet ? {
          ...sheetStyle,
          ...(picker ? {
            "--chat-controls-height": controlsHeight,
            "--chat-available-height": sheetStyle?.maxHeight ?? "100dvh",
            height: `calc(var(--chat-controls-height) + ${listHeight})`,
            maxHeight: "var(--chat-sheet-limit, var(--chat-available-height))",
          } : {}),
          paddingBottom: "var(--instafy-safe-area-inset-bottom)",
          paddingLeft: "var(--instafy-safe-area-inset-left)",
          paddingRight: "var(--instafy-safe-area-inset-right)",
          transform: dragOffset > 0 ? `translateY(${dragOffset}px)` : undefined,
        } : {
          // Inset controls, never the painted surface (including the home-indicator area).
          paddingTop: "var(--instafy-safe-area-inset-top)",
          paddingBottom: "var(--instafy-safe-area-inset-bottom)",
          paddingLeft: "var(--instafy-safe-area-inset-left)",
        }}
      >
        <Dialog aria-label="Navigation" className="h-full outline-none">
          <div ref={controlsRef} className="relative flex h-full min-h-0 flex-col" style={bottomSheet ? undefined : style} data-testid="mobile-sidebar-controls">
            {bottomSheet ? <Handle type={showCloseFooter ? undefined : "button"}
              aria-hidden={showCloseFooter || undefined} aria-label={showCloseFooter ? undefined : "Close navigation"}
              title={showCloseFooter ? undefined : "Close navigation"}
              className={`flex ${showCloseFooter ? "h-7" : "h-11 w-full rounded-t-[1.75rem] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-400"} shrink-0 touch-none items-center justify-center`}
              data-testid="mobile-navigation-sheet-handle"
              onClick={showCloseFooter ? undefined : () => { if (!suppressHandleClick.current) onClose(); }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") suppressHandleClick.current = false;
                if (picker && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                  event.preventDefault();
                  setExpanded(event.key === "ArrowUp");
                }
              }}
              onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                suppressHandleClick.current = false;
                dragOrigin.current = { id: event.pointerId, y: event.clientY };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (dragOrigin.current?.id === event.pointerId) {
                  if (Math.abs(event.clientY - dragOrigin.current.y) > 8) suppressHandleClick.current = true;
                  setDragOffset(event.clientY - dragOrigin.current.y);
                }
              }}
              onPointerUp={(event) => {
                if (dragOrigin.current?.id !== event.pointerId) return;
                const delta = event.clientY - dragOrigin.current.y;
                if (Math.abs(delta) > 8) suppressHandleClick.current = true;
                dragOrigin.current = null; setDragOffset(0);
                if (delta > 48) onClose();
                else if (picker && delta < -35) setExpanded(true);
              }}
              onPointerCancel={() => { suppressHandleClick.current = true; dragOrigin.current = null; setDragOffset(0); }}>
              <span className="h-1 w-9 rounded-full bg-slate-300 dark:bg-slate-600" />
            </Handle> : null}
            {!bottomSheet ? contextBar : null}
            <div className={`min-h-0 flex-1 ${picker ? "[container:chat-sheet/size]" : ""}`}>{children}</div>
            {bottomSheet ? contextBar : null}
            {bottomSheet && showCloseFooter ? <div className="shrink-0 border-t border-slate-200/70 px-3 py-1 dark:border-white/10">
              <Button variant="ghost" className="!min-h-12 w-full gap-2" onPress={onClose} aria-label="Close navigation" data-testid="mobile-navigation-sheet-close">
                <NavArrowDown className="h-5 w-5" aria-hidden="true" /> Close
              </Button>
            </div> : null}
          </div>
        </Dialog>
      </Modal>
  );
// Closing resets navigation. Keep the outgoing view and its presentation
// intact until the portal disappears, including when leaving a bottom sheet.
}, (_, next) => next.isOpen === false);
