import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
} from "react";
import { Camera, Xmark } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { Card } from "../../../components/Card";
import { Checkbox } from "../../../components/Checkbox";
import { Text } from "../../../components/Text";
import { Textarea } from "../../../components/Textarea";
import { StudioDialogBody, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { instafyBuildInfo } from "../../../config/buildInfo";
import { UUID_PATTERN } from "../../../notifications/notificationContract";
import type { BuildLogEntry } from "../../../types";
import { controllerClient } from "../../../sdk/instafy";
import { prepareAutomationReportReceipt } from "../../../services/automationReportReceipt";
import { useStatus } from "../../../status/useStatus";
import { collectAppReleaseMetadata } from "../../../updates/releaseMetadata";
import {
  assertBugReportScreenshotTotalBytes,
  buildBugReportScreenshotDrafts,
  buildBugReportScreenshotDraftFromDataUrl,
  BUG_REPORT_MAX_SCREENSHOTS,
  BUG_REPORT_MAX_SCREENSHOT_TOTAL_BYTES,
  BUG_REPORT_SCREENSHOT_ACCEPT,
  formatBugReportFileSize,
  isSupportedBugReportScreenshotMediaType,
  type BugReportScreenshotDraft,
} from "./bugReportDrafts";
import { BugReportScreenshotModal } from "./BugReportScreenshotModal";
import { useReportAutomation } from "./useReportAutomation";
import { sanitizeBugReportLocation } from "./bugReportDiagnostics";

const {
  submit: submitControllerBugReport,
  createRequestId: createControllerBugReportRequestId,
} = controllerClient.bugReports;

interface BugReportDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenReport: (reportId: string) => void;
  currentUserId: string;
  isUserSessionCurrent: (expectedUserId: string) => boolean;
  initialMessage?: string;
  initialDetails?: string;
  initialScreenshots?: BugReportScreenshotDraft[];
  activeProjectId: string | null;
  activeConversationId: string | null;
  activeConversationLocalId?: string | null;
  activeRuntimeId: string | null;
  controllerProjectMissing: boolean;
  appLogs: BuildLogEntry[];
}

type BugReportSubmissionPayload = Parameters<typeof submitControllerBugReport>[0];

interface BugReportSubmissionAttempt {
  key: string;
  requestId: string;
  payload: BugReportSubmissionPayload;
}

function automationStepsError(steps: string): string | null {
  if (/(?![\t\n])[\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(steps)) {
    return "Remove hidden control or direction characters from the steps.";
  }
  if (new TextEncoder().encode(steps.trim()).byteLength > 2048) {
    return "Shorten the steps to 2,048 UTF-8 bytes or less.";
  }
  return null;
}

function trimOptional(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildInitialDescription(message?: string, details?: string): string {
  const normalizedMessage = trimOptional(message ?? "") ?? "";
  const normalizedDetails = trimOptional(details ?? "") ?? "";
  if (normalizedMessage && normalizedDetails) {
    if (normalizedDetails === normalizedMessage) {
      return normalizedDetails;
    }
    return `${normalizedMessage}\n\n${normalizedDetails}`;
  }
  return normalizedDetails || normalizedMessage;
}

function buildBugReportSummary(description: string): string {
  const firstLine = description
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?? description.trim();
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 120) {
    return collapsed;
  }
  return `${collapsed.slice(0, 117).trimEnd()}...`;
}

export function BugReportDialog({
  isOpen,
  onOpenChange,
  onOpenReport,
  currentUserId,
  isUserSessionCurrent,
  initialMessage,
  initialDetails,
  initialScreenshots,
  activeProjectId: studioProjectId,
  activeConversationId,
  activeConversationLocalId,
  activeRuntimeId,
  controllerProjectMissing,
  appLogs,
}: BugReportDialogProps) {
  // Studio stores an empty string when no space is open. Support expects null.
  const activeProjectId = studioProjectId === "" ? null : studioProjectId;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const submissionAttemptsRef = useRef(new Map<string, BugReportSubmissionAttempt>());
  const submissionInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const [description, setDescription] = useState(() => buildInitialDescription(initialMessage, initialDetails));
  const [screenshots, setScreenshots] = useState<BugReportScreenshotDraft[]>([]);
  const [selectedScreenshotId, setSelectedScreenshotId] = useState<string | null>(null);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
  const { draft: automationDraft, setDraft: setAutomationDraft, invitation } =
    useReportAutomation(isOpen, currentUserId, activeProjectId);
  const [submitting, setSubmitting] = useState(false);
  const { showStatus } = useStatus();

  useEffect(() => {
    // React StrictMode intentionally runs effect setup/cleanup/setup once in
    // development. Reassert the live state during setup so the second setup is
    // not mistaken for an unmounted dialog by asynchronous submission guards.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setDescription(buildInitialDescription(initialMessage, initialDetails));
    setScreenshots(initialScreenshots?.map((screenshot) => ({ ...screenshot })) ?? []);
    setSelectedScreenshotId(null);
    setIncludeDiagnostics(false);
    submissionAttemptsRef.current.clear();
  }, [initialDetails, initialMessage, initialScreenshots, isOpen]);

  useEffect(() => {
    return () => {
      screenshots.forEach((screenshot) => {
        if (screenshot.previewUrl.startsWith("blob:")) {
          URL.revokeObjectURL(screenshot.previewUrl);
        }
      });
    };
  }, [screenshots]);

  const automation = isOpen && automationDraft?.userId === currentUserId &&
    automationDraft.projectId === activeProjectId && isUserSessionCurrent(currentUserId)
    ? automationDraft
    : null;
  const shareSteps = automation && !automation.signal.aborted;
  const automationReproduction = shareSteps ? trimOptional(automation.steps) : null;
  const stepsError = shareSteps && automation.mismatch
    ? "Check that the steps match the invitation exactly, or clear them to send a regular report."
    : shareSteps ? automationStepsError(automation.steps) : null;

  // The reporter may still edit the form while the invitation is being checked.
  const draftRevision = useRef(0);
  useLayoutEffect(() => {
    draftRevision.current += 1;
  }, [description, automationDraft, screenshots, includeDiagnostics, activeConversationId,
    activeConversationLocalId, activeRuntimeId, controllerProjectMissing]);

  const attachFiles = useCallback(
    async (files: File[]) => {
      try {
        const drafts = await buildBugReportScreenshotDrafts(files, screenshots);
        setScreenshots((current) => [...current, ...drafts]);
      } catch (error) {
        const nextMessage = error instanceof Error ? error.message : "Unable to attach screenshot.";
        showStatus(nextMessage, "error", 3500);
      }
    },
    [screenshots, showStatus],
  );

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      if (files.length > 0) {
        void attachFiles(files);
      }
      event.target.value = "";
    },
    [attachFiles],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement | HTMLInputElement | HTMLTextAreaElement>) => {
      const clipboardData = event.clipboardData;
      if (!clipboardData) {
        return;
      }
      const imageFiles = Array.from(clipboardData.items ?? [])
        .filter(
          (item) =>
            item.kind === "file" &&
            isSupportedBugReportScreenshotMediaType(item.type),
        )
        .map((item) => item.getAsFile())
        .filter((file): file is File => file instanceof File);
      if (imageFiles.length === 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void attachFiles(imageFiles);
    },
    [attachFiles],
  );

  const handleRemoveScreenshot = useCallback((id: string) => {
    setScreenshots((current) => current.filter((draft) => draft.id !== id));
    setSelectedScreenshotId((current) => (current === id ? null : current));
  }, []);

  const selectedScreenshot = useMemo(
    () => screenshots.find((draft) => draft.id === selectedScreenshotId) ?? null,
    [screenshots, selectedScreenshotId],
  );

  const handleSaveAnnotatedScreenshot = useCallback(
    async (dataUrl: string) => {
      if (!selectedScreenshotId) {
        return;
      }
      try {
        const nextDraft = buildBugReportScreenshotDraftFromDataUrl(dataUrl, {
          fileName: screenshots.find((draft) => draft.id === selectedScreenshotId)?.fileName,
        });
        assertBugReportScreenshotTotalBytes(
          screenshots.reduce(
            (total, draft) =>
              total + (draft.id === selectedScreenshotId ? nextDraft.byteLength : draft.byteLength),
            0,
          ),
        );
        setScreenshots((current) =>
          current.map((draft) =>
            draft.id === selectedScreenshotId
              ? {
                  ...draft,
                  previewUrl: nextDraft.previewUrl,
                  mediaType: nextDraft.mediaType,
                  dataBase64: nextDraft.dataBase64,
                  byteLength: nextDraft.byteLength,
                }
              : draft,
          ),
        );
        showStatus("Screenshot markup saved.", "success", 2500);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to save screenshot markup.";
        showStatus(message, "error", 3500);
      }
    },
    [screenshots, selectedScreenshotId, showStatus],
  );

  const handleSubmit = useCallback(async () => {
    const normalizedDescription = trimOptional(description);
    if (!normalizedDescription) {
      showStatus("Add a short description before sending the report.", "error", 3500);
      return;
    }
    try {
      assertBugReportScreenshotTotalBytes(
        screenshots.reduce((total, screenshot) => total + screenshot.byteLength, 0),
      );
    } catch (error) {
      showStatus(
        error instanceof Error ? error.message : "The screenshots are too large.",
        "error",
        3500,
      );
      return;
    }
    if (stepsError || invitation === "uncertain" || submissionInFlightRef.current) {
      return;
    }
    const submissionUserId = currentUserId;
    const signal = automationReproduction ? automation?.signal : undefined;
    const isCurrentSubmission = () => mountedRef.current &&
      isUserSessionCurrent(submissionUserId) && !signal?.aborted;
    if (!isCurrentSubmission()) return;

    const reportScreenshots = screenshots.map((screenshot) => ({
      fileName: screenshot.fileName,
      mediaType: screenshot.mediaType,
      dataBase64: screenshot.dataBase64,
      byteLength: screenshot.byteLength,
    }));
    const reportLogs = includeDiagnostics ? appLogs : [];
    const diagnosticMetadata = includeDiagnostics
      ? {
          location: sanitizeBugReportLocation(
            typeof window !== "undefined" ? window.location.href : null,
          ),
          userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
          mode: import.meta.env.MODE,
          controllerProjectMissing,
          activeConversationLocalId,
          build: instafyBuildInfo,
        }
      : {};
    const basePayload = {
      message: buildBugReportSummary(normalizedDescription),
      details: normalizedDescription,
      ...(automationReproduction ? { automationReproduction } : {}),
      projectId: activeProjectId,
      conversationId: activeConversationId,
      runtimeId: activeRuntimeId,
      metadata: diagnosticMetadata,
      logs: reportLogs,
      screenshots: reportScreenshots,
      expectedUserId: submissionUserId,
    } satisfies BugReportSubmissionPayload;
    // Keep background diagnostics out of the retry identity. Once an opted-in
    // upload may have reached the controller, a later render can contain new
    // app/runtime logs; that must retry the exact captured payload and UUID,
    // not create a second report merely because ambient logs advanced.
    const submissionKey = JSON.stringify({
      message: basePayload.message,
      details: basePayload.details,
      automationReproduction,
      projectId: basePayload.projectId,
      conversationId: basePayload.conversationId,
      runtimeId: basePayload.runtimeId,
      screenshots: basePayload.screenshots,
      includeDiagnostics,
      expectedUserId: basePayload.expectedUserId,
    });

    // A retry can recover a previously committed request. Only an invitation
    // present before the original submission may receive its acknowledgment.
    let attempt = submissionAttemptsRef.current.get(submissionKey);
    const receipt = automationReproduction && !attempt
      ? prepareAutomationReportReceipt(submissionUserId, activeProjectId, automationReproduction, isUserSessionCurrent)
      : undefined;
    const joined = automationReproduction ? automation?.invitation : undefined;
    const revision = draftRevision.current;
    let deliver = joined ? undefined : receipt?.claim();
    let confirmed: Awaited<ReturnType<typeof submitControllerBugReport>> = null;
    submissionInFlightRef.current = true;
    setSubmitting(true);
    try {
      if (!attempt) {
        const releaseMetadata = includeDiagnostics
          ? await collectAppReleaseMetadata().catch(() => null)
          : null;
        if (!isCurrentSubmission()) return;
        if (joined && automation) {
          if (!receipt) return joined.hold();
          const matches = await receipt.matches();
          if (!isCurrentSubmission() || revision !== draftRevision.current) return;
          if (!matches) {
            setAutomationDraft({ ...automation, mismatch: true });
            return;
          }
          deliver = receipt.claim();
          if (!deliver) return joined.hold();
        }
        const payload: BugReportSubmissionPayload = {
          ...basePayload,
          metadata: includeDiagnostics
            ? { ...diagnosticMetadata, release: releaseMetadata }
            : {},
        };
        attempt = {
          key: submissionKey,
          requestId: createControllerBugReportRequestId(),
          payload,
        };
        submissionAttemptsRef.current.set(submissionKey, attempt);
      }

      if (joined) {
        if (!joined.start()) return;
        // A prior attempt may have arrived before this invitation existed.
        // Keep the draft on hold without sending it or claiming its receipt.
        if (!deliver) return joined.hold();
      }
      const result = await submitControllerBugReport({
        ...attempt.payload,
        clientRequestId: attempt.requestId,
      }, signal);
      if (!isCurrentSubmission()) return;
      const reportId = result?.id;
      if (!reportId || !UUID_PATTERN.test(reportId)) {
        throw new Error("Couldn’t confirm the report was sent. Try again.");
      }
      confirmed = result;
      joined?.confirm();
      if (submissionAttemptsRef.current.get(attempt.key)?.requestId === attempt.requestId) {
        submissionAttemptsRef.current.delete(attempt.key);
      }

      showStatus("Issue report sent. Find it in Support.", "success", 10_000, {
        actionLabel: "View report",
        actionOnPress: true,
        onAction: () => {
          if (mountedRef.current && isUserSessionCurrent(submissionUserId)) {
            onOpenReport(reportId);
          }
        },
      });
      onOpenChange(false);
    } catch (error) {
      if (!isCurrentSubmission()) return;
      const nextMessage = joined ? "Check Support to see if your report arrived."
        : error instanceof Error ? error.message : "Unable to submit issue report.";
      showStatus(nextMessage, "error", 4500);
    } finally {
      if (!confirmed && deliver) joined?.hold();
      void deliver?.(confirmed);
      submissionInFlightRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    activeConversationId,
    activeConversationLocalId,
    activeProjectId,
    activeRuntimeId,
    appLogs,
    automation,
    automationReproduction,
    invitation,
    controllerProjectMissing,
    description,
    includeDiagnostics,
    currentUserId,
    isUserSessionCurrent,
    onOpenChange,
    onOpenReport,
    screenshots,
    setAutomationDraft,
    showStatus,
    stepsError,
  ]);

  return (
    <StudioDialogModal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={!submitting}
      dialogAriaLabel="Report issue"
      data-testid="bug-report-modal"
      size="lg"
      modalClassName="overflow-hidden p-0"
    >
      <div className="flex max-h-[min(90dvh,48rem)] flex-col overflow-hidden" data-bug-report-overlay="true">
        <StudioDialogHeader
          title="Report issue"
          description="Describe what broke and review what information will be shared with support."
          descriptionClassName="max-w-xl"
          onClose={() => onOpenChange(false)}
          closeLabel="Close issue report"
          closeButtonDisabled={submitting}
        />

        <StudioDialogBody className="flex-1 space-y-5 overflow-y-auto">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <Text as="label" variant="caption" tone="secondary" className="font-medium" htmlFor="bug-report-description">
                Describe the issue
              </Text>
              <Button
                onPress={() => fileInputRef.current?.click()}
                variant="outline"
                size="sm"
                radius="full"
                className="shrink-0"
              >
                <Camera className="h-4 w-4" />
                Add screenshots
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept={BUG_REPORT_SCREENSHOT_ACCEPT}
                multiple
                className="hidden"
                onChange={handleFileChange}
              />
            </div>
            <Text variant="caption" tone="secondary">
              Paste or attach up to {BUG_REPORT_MAX_SCREENSHOTS} PNG, JPEG, or WebP screenshots,
              up to 4 MB each and {BUG_REPORT_MAX_SCREENSHOT_TOTAL_BYTES / (1024 * 1024)} MB total.
            </Text>
            <Textarea
              id="bug-report-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              onPaste={handlePaste}
              placeholder="What happened, what you expected, and any steps that help reproduce it."
              radius="2xl"
              rows={6}
              data-testid="bug-report-description"
            />
            <div className="flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
              <Text variant="caption" tone="secondary" data-testid="bug-report-screenshot-dropzone">
                Screenshots: {screenshots.length}/{BUG_REPORT_MAX_SCREENSHOTS}
              </Text>
            </div>
            {screenshots.length > 0 ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {screenshots.map((screenshot) => (
                  <Card key={screenshot.id} tone="default" radius="2xl" shadow="none" padding="sm" className="space-y-3">
                    <button
                      type="button"
                      className="block w-full overflow-hidden rounded-xl"
                      onClick={() => setSelectedScreenshotId(screenshot.id)}
                      aria-label={`Open ${screenshot.fileName} fullscreen`}
                    >
                      <img
                        src={screenshot.previewUrl}
                        alt={screenshot.fileName}
                        className="h-32 w-full rounded-xl object-cover transition-transform hover:scale-[1.01]"
                      />
                    </button>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <Text variant="bodyStrong" className="truncate">
                          {screenshot.fileName}
                        </Text>
                        <Text variant="caption" tone="secondary" className="mt-1 block">
                          {formatBugReportFileSize(screenshot.byteLength)}
                        </Text>
                      </div>
                      <IconButton
                        onPress={() => handleRemoveScreenshot(screenshot.id)}
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${screenshot.fileName}`}
                      >
                        <Xmark className="h-4 w-4" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </Card>
                ))}
              </div>
            ) : null}
            {invitation && isUserSessionCurrent(currentUserId) ? (
              typeof invitation === "object" ? (
                <div className="space-y-2">
                  <Text variant="caption" tone="secondary">
                    Join a private AI automation for this report. If you send reproduction steps,
                    the operator can verify delivery using the report ID and submission time.
                  </Text>
                  <Button variant="outline" size="sm" isDisabled={submitting}
                    data-testid="bug-report-join-automation" onPress={invitation.join}>
                    Join automation
                  </Button>
                </div>
              ) : (
                <Text role="status" variant="caption">
                  {invitation === "waiting" ? "Waiting for the automation. You can still send a regular report."
                    : invitation === "uncertain" ? "We couldn’t confirm delivery. Check Support before sending another report."
                    : "The connection ended. You can still send the report without the automation steps."}
                </Text>
              )
            ) : null}
            {automation ? (
              <div className="space-y-2 py-2">
                <Text
                  as="label"
                  variant="caption"
                  className="block font-medium"
                  htmlFor="bug-report-automation-reproduction"
                >
                  Steps for private AI automation (optional)
                </Text>
                <Text id="bug-report-automation-help" variant="caption">
                  Help the AI reproduce this issue. Only the steps you enter here go to the
                  private AI automation. Leave out emails, passwords and other private information.
                </Text>
                <Textarea
                  id="bug-report-automation-reproduction"
                  data-testid="bug-report-automation-reproduction"
                  aria-describedby={stepsError
                    ? "bug-report-automation-help bug-report-automation-error"
                    : "bug-report-automation-help"}
                  aria-invalid={Boolean(stepsError)}
                  autoComplete="off"
                  disabled={submitting || !shareSteps}
                  value={automation.steps}
                  onChange={(event) => setAutomationDraft({ ...automation, steps: event.target.value, mismatch: false })}
                  radius="2xl"
                  rows={3}
                />
                {stepsError ? (
                  <Text id="bug-report-automation-error" role="alert" variant="caption" tone="danger">
                    {stepsError}
                  </Text>
                ) : null}
              </div>
            ) : null}
            <Card tone="muted" radius="2xl" shadow="none" padding="sm" className="space-y-3">
              <div>
                <Text variant="bodyStrong">What will be sent</Text>
                <Text variant="caption" tone="secondary" className="mt-1 block">
                  Your description, the current space and conversation context, and only the screenshots shown above. Your signed-in identity and email are attached for ownership and support contact.
                </Text>
                {automationReproduction && !stepsError ? (
                  <Text variant="caption" className="mt-1 block">
                    Your reproduction steps will go to the private AI automation.
                    {automation?.invitation ? " Its operator can verify the report ID and submission time." : null}
                  </Text>
                ) : null}
              </div>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">
                <Text variant="caption" tone="secondary">Space context: {activeProjectId ? "Included" : "None"}</Text>
                <Text variant="caption" tone="secondary">Conversation context: {activeConversationId ? "Included" : "None"}</Text>
                <Text variant="caption" tone="secondary">Machine context: {activeRuntimeId ? "Included" : "None"}</Text>
              </div>
              <Checkbox
                isSelected={includeDiagnostics}
                onChange={setIncludeDiagnostics}
                label="Include diagnostics"
                description="Share app logs plus browser, build, release, and page-path information. This is off by default."
                data-testid="bug-report-include-diagnostics"
              />
              {includeDiagnostics ? (
                <Card tone="default" radius="xl" shadow="none" padding="sm" data-testid="bug-report-diagnostics-preview">
                  <Text variant="caption" tone="secondary" className="font-medium">Diagnostics preview</Text>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600 dark:text-slate-300">
                    <li>{appLogs.length} app log entries</li>
                    <li>App mode, build identifier, and release information</li>
                    <li>Browser or device user-agent information</li>
                    <li>
                      Page: {sanitizeBugReportLocation(typeof window !== "undefined" ? window.location.href : null) ?? "Unavailable"}
                    </li>
                  </ul>
                  <Text variant="caption" tone="muted" className="mt-2 block">
                    URL query parameters and fragments are removed. Your account email is used for ownership and contact, but is not duplicated inside optional diagnostics.
                  </Text>
                </Card>
              ) : null}
            </Card>
          </div>

          <div className="flex items-center justify-end gap-3">
            <Button
              onPress={() => onOpenChange(false)}
              variant="ghost"
              size="sm"
              radius="full"
              isDisabled={submitting}
            >
              Cancel
            </Button>
            <Button
              onPress={handleSubmit}
              variant="primary"
              size="sm"
              radius="full"
              isDisabled={submitting || Boolean(stepsError) || invitation === "uncertain"}
              data-testid="bug-report-submit"
            >
              {submitting ? "Sending…" : "Send report"}
            </Button>
          </div>
        </StudioDialogBody>
      </div>
      <BugReportScreenshotModal
        isOpen={selectedScreenshot !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedScreenshotId(null);
          }
        }}
        src={selectedScreenshot?.previewUrl ?? null}
        alt={selectedScreenshot?.fileName ?? "Screenshot"}
        editable
        onSave={handleSaveAnnotatedScreenshot}
      />
    </StudioDialogModal>
  );
}
