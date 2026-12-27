import { useId, type ReactNode } from "react";
import { Button } from "../Button";
import { Text } from "../Text";
import { StudioDialogBody } from "./StudioDialogLayout";
import { StudioDialogModal } from "./StudioModal";

/**
 * One confirm step, for History's actions (Revert, Remove) and for deleting an
 * automation. The safe choice is focused first; Escape and the backdrop cancel.
 */
export function StudioConfirmDialog({
  isOpen,
  title,
  detail = null,
  body,
  children = null,
  cancelLabel,
  confirmLabel,
  confirmDisabled = false,
  destructive = false,
  onCancel,
  onConfirm,
  testId,
}: {
  isOpen: boolean;
  title: string;
  /** What the action applies to (a version, an entry), named in the dialog. */
  detail?: string | null;
  body: string;
  /** A choice that goes with the action, between the text and the buttons. */
  children?: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  testId: string;
}) {
  const textId = useId();
  return (
    <StudioDialogModal
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      isDismissable
      dialogAriaLabel={detail ? `${title} ${detail}` : title}
      // The focus starts on Cancel, below the text and the choice.
      dialogAriaDescribedBy={textId}
      layout="editor"
      gutter="responsive"
      data-testid={testId}
    >
      <StudioDialogBody scrollable className="[overflow-wrap:anywhere]">
        <Text as="h2" variant="subtitle" tone="primary">{title}</Text>
        {detail ? (
          <Text variant="bodyStrong" className="mt-2 break-words" data-testid={`${testId}-detail`}>
            {detail}
          </Text>
        ) : null}
        <div id={textId}>
          <Text tone="muted" className="mt-2">{body}</Text>
          {/* Says a choice that shows up only once the dialog is open. */}
          <div aria-live="polite" className="mt-4 empty:mt-0">{children}</div>
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button variant="outline" onPress={onCancel} autoFocus data-testid={`${testId}-cancel`}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            isDisabled={confirmDisabled}
            onPress={onConfirm}
            data-testid={`${testId}-confirm`}
          >
            {confirmLabel}
          </Button>
        </div>
      </StudioDialogBody>
    </StudioDialogModal>
  );
}
