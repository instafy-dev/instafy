import { useCallback, useEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { useNativeBackButtonAction } from "../../native/useNativeBackButtonAction";
import { StudioDialogGutterContext, type StudioDialogGutter } from "./StudioDialogSpacing";
import { StudioModalNativeOcclusion } from "./studioModalOcclusion";
import { useStudioMediaImmersive } from "./studioMediaLayout";
import {
  Dialog,
  Modal,
  ModalOverlay,
  composeRenderProps,
  type ModalOverlayProps,
} from "react-aria-components";

const OVERLAY_BASE =
  "fixed inset-0 z-[80] flex items-center justify-center pb-[max(var(--instafy-safe-area-inset-bottom),1rem)] pl-[max(var(--instafy-safe-area-inset-left),1rem)] pr-[max(var(--instafy-safe-area-inset-right),1rem)] pt-[max(var(--instafy-safe-area-inset-top),1rem)]";

const MODAL_BASE =
  "w-full rounded-2xl border shadow-xl outline-none";

const IMMERSIVE_OVERLAY_BASE = "fixed inset-0 z-[80] flex items-center justify-center";
const IMMERSIVE_MODAL_BASE = "dark h-dvh w-full max-w-none overflow-hidden text-slate-100 outline-none";
const IMMERSIVE_DIALOG_BASE = "relative flex h-full min-h-0 w-full flex-col outline-none";
const MEDIA_SAFE_AREA_STYLE = {
  "--studio-media-safe-top": "max(var(--instafy-safe-area-inset-top, 0px), 1rem)",
  "--studio-media-safe-right": "max(var(--instafy-safe-area-inset-right, 0px), 1rem)",
  "--studio-media-safe-bottom": "max(var(--instafy-safe-area-inset-bottom, 0px), 1rem)",
  "--studio-media-safe-left": "max(var(--instafy-safe-area-inset-left, 0px), 1rem)",
} as CSSProperties;

export type StudioDialogSize = "sm" | "md" | "lg" | "media";

const MODAL_SIZE_CLASSES: Record<StudioDialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-lg",
  lg: "max-w-2xl",
  media: "max-w-[min(90vw,80rem)]",
};

export type StudioDialogAppearance = "default" | "dark";

const OVERLAY_APPEARANCE_CLASSES: Record<StudioDialogAppearance, string> = {
  default: "bg-black/40 backdrop-blur-sm",
  dark: "bg-zinc-950/70 backdrop-blur-sm",
};

export type StudioDialogBackdrop = "standard" | "opaque";
export type StudioDialogLayout = "default" | "editor" | "media";

const EDITOR_MODAL_CLASS =
  "max-h-[calc(100dvh-max(var(--instafy-safe-area-inset-top,0px),1rem)-max(var(--instafy-safe-area-inset-bottom,0px),1rem))] overflow-hidden";
const EDITOR_DIALOG_CLASS = "flex max-h-[inherit] min-h-0 flex-col";

const MODAL_APPEARANCE_CLASSES: Record<StudioDialogAppearance, string> = {
  default:
    "border-slate-200 bg-white dark:border-[color:var(--color-studio-dark-panel-border)] dark:bg-[var(--color-studio-dark-panel)]",
  dark: "dark border-white/10 bg-zinc-950 text-slate-100",
};

interface StudioDialogModalProps extends ModalOverlayProps {
  children: ReactNode;
  /** A modal with drill-in steps can consume Back without dismissing its surface. */
  onNativeBack?: () => void;
  appearance?: StudioDialogAppearance;
  backdrop?: StudioDialogBackdrop;
  /** Form widths: 24/32/42rem; media uses up to 90vw/80rem. Safe-area clearance still applies. */
  size?: StudioDialogSize;
  /** Shared section gutters. Responsive is 16px narrow / 20px at sm and above. */
  gutter?: StudioDialogGutter;
  /** Editor bounds sections; media uses that desktop frame and an immersive mobile shell. */
  layout?: StudioDialogLayout;
  /** False only when the modal contains the native surface itself, such as fullscreen. */
  occludesNativeSurface?: boolean;
  modalClassName?: ModalOverlayProps["className"];
  modalStyle?: CSSProperties;
  dialogClassName?: string;
  dialogRef?: Ref<HTMLElement>;
  dialogAriaLabel?: string;
  dialogAriaLabelledBy?: string;
  /** What is read with the name as the dialog opens, for text the first focus would pass over. */
  dialogAriaDescribedBy?: string;
}

// Open Studio dialogs, innermost last: only the top one answers a key.
const openStudioDialogs: object[] = [];

function focusIsLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement;
}

/**
 * React Aria closes a dialog on Escape only while focus is inside it. A
 * control that disables itself while it works (Copy on the invite dialog)
 * drops focus to <body>, and from then on Escape did nothing and Tab started
 * from the page behind the backdrop. While focus is lost, the top dialog takes
 * Escape (unless keyboard dismissal is disabled) and takes Tab back inside.
 */
function useDialogKeysWithoutFocus(
  isOpen: boolean,
  keyboardDismissable: boolean,
  close: () => void,
  dialogNode: () => HTMLElement | null,
) {
  const latest = useRef({ keyboardDismissable, close, dialogNode });
  latest.current = { keyboardDismissable, close, dialogNode };
  useEffect(() => {
    if (!isOpen) return;
    const token = {};
    openStudioDialogs.push(token);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (openStudioDialogs[openStudioDialogs.length - 1] !== token || !focusIsLost()) return;
      if (event.key === "Escape") {
        if (!latest.current.keyboardDismissable) return;
        event.preventDefault();
        latest.current.close();
      } else if (event.key === "Tab") {
        latest.current.dialogNode()?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const index = openStudioDialogs.lastIndexOf(token);
      if (index >= 0) openStudioDialogs.splice(index, 1);
    };
  }, [isOpen]);
}

export function StudioDialogModal({
  children,
  onNativeBack,
  appearance = "default",
  backdrop = "standard",
  size,
  gutter = "default",
  layout = "default",
  occludesNativeSurface = true,
  className,
  modalClassName,
  modalStyle,
  dialogClassName,
  dialogRef,
  dialogAriaLabel,
  dialogAriaLabelledBy,
  dialogAriaDescribedBy,
  ...props
}: StudioDialogModalProps) {
  const immersive = useStudioMediaImmersive(layout === "media");
  // Native Back closes the top modal before drawers/routes, including on wider
  // phones. A busy modal consumes Back without dismissing its underlying page.
  useNativeBackButtonAction(Boolean(props.isOpen), () => {
    if (props.isKeyboardDismissDisabled) return;
    if (onNativeBack) onNativeBack();
    else props.onOpenChange?.(false);
  });
  const dialogNodeRef = useRef<HTMLElement | null>(null);
  const setDialogNode = useCallback((node: HTMLElement | null) => {
    dialogNodeRef.current = node;
    if (typeof dialogRef === "function") dialogRef(node);
    else if (dialogRef) (dialogRef as { current: HTMLElement | null }).current = node;
  }, [dialogRef]);
  useDialogKeysWithoutFocus(
    Boolean(props.isOpen),
    !props.isKeyboardDismissDisabled,
    () => props.onOpenChange?.(false),
    () => dialogNodeRef.current,
  );
  const normalizedDialogLabelledBy = dialogAriaLabelledBy?.trim() || undefined;
  const normalizedDialogLabel = normalizedDialogLabelledBy
    ? undefined
    : dialogAriaLabel?.trim() || "Dialog";
  const overlayClasses = [
    immersive ? IMMERSIVE_OVERLAY_BASE : OVERLAY_BASE,
    backdrop === "opaque" || immersive ? "bg-zinc-950" : OVERLAY_APPEARANCE_CLASSES[appearance],
  ].join(" ");
  const modalClasses = immersive ? IMMERSIVE_MODAL_BASE : [
    MODAL_BASE,
    MODAL_SIZE_CLASSES[size ?? (layout === "media" ? "media" : "md")],
    MODAL_APPEARANCE_CLASSES[appearance],
    layout !== "default" ? EDITOR_MODAL_CLASS : "",
    layout === "media" ? "h-full" : "",
  ].filter(Boolean).join(" ");
  const dialogClasses = immersive ? IMMERSIVE_DIALOG_BASE : [
    "outline-none", layout !== "default" ? EDITOR_DIALOG_CLASS : "", layout === "media" ? "h-full" : "",
  ].filter(Boolean).join(" ");

  return (
    <ModalOverlay
      {...props}
      className={composeRenderProps(className, (value) =>
        `${overlayClasses}${value ? ` ${value}` : ""}`
      )}
    >
      <Modal
        style={modalStyle}
        className={composeRenderProps(modalClassName, (value) =>
          [modalClasses, value].filter(Boolean).join(" ")
        )}
      >
        <Dialog
          ref={setDialogNode}
          className={[dialogClasses, dialogClassName].filter(Boolean).join(" ")}
          data-media-immersive={layout === "media" ? String(immersive) : undefined}
          style={layout === "media" ? MEDIA_SAFE_AREA_STYLE : undefined}
          aria-label={normalizedDialogLabel}
          aria-labelledby={normalizedDialogLabelledBy}
          aria-describedby={dialogAriaDescribedBy}
        >
          <StudioModalNativeOcclusion enabled={occludesNativeSurface} />
          <StudioDialogGutterContext.Provider value={gutter}>{children}</StudioDialogGutterContext.Provider>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
