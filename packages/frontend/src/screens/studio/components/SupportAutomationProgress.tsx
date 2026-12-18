import { CheckCircle, ClipboardCheck, Clock, GitBranch, Search, WarningTriangle } from "iconoir-react";
import { Card } from "../../../components/Card";
import { Text } from "../../../components/Text";
import type { ControllerSupportAutomationStage } from "../../../sdk/instafy";
import { SEMANTIC_TONE_CLASSES } from "../../../theme/semanticTones";

const stages = {
  received: {
    icon: ClipboardCheck,
    title: "Steps received",
    description: "Support has your latest message and the steps you shared.",
  },
  queued: {
    icon: Clock,
    title: "Investigation queued",
    description: "The automation is waiting to start work on your report.",
  },
  investigating: {
    icon: Search,
    title: "Investigation in progress",
    description: "The automation is working on your report.",
  },
  investigated: {
    icon: ClipboardCheck,
    title: "Investigation finished",
    description: "Check the conversation below for updates from Support.",
  },
  changeProposed: {
    icon: GitBranch,
    title: "Fix proposed",
    description: "A pull request has been opened for this report. The fix hasn’t shipped yet.",
  },
  needsAttention: {
    icon: WarningTriangle,
    title: "Support follow-up needed",
    description: "The automation stopped before it could finish. Your report is still with Support.",
  },
  awaitingRelease: {
    icon: Clock,
    title: "Awaiting release",
    description: "A fix is pending release. Check the conversation below for availability.",
  },
  resolved: {
    icon: CheckCircle,
    title: "Resolved",
    description: "Support marked this report as resolved. Reply below to reopen it.",
  },
} as const;

export function SupportAutomationProgress({ stage }: { stage: ControllerSupportAutomationStage }) {
  const { icon: Icon, title, description } = stages[stage];
  const tone = stage === "resolved" ? "success" : stage === "needsAttention" ? "warning" : "info";
  return (
    <Card
      role="status"
      aria-label="Private AI automation"
      data-testid="support-automation-progress"
      tone={tone}
      padding="sm"
      shadow="none"
      className="flex items-start gap-3"
    >
      <Icon aria-hidden="true" className={`mt-0.5 h-5 w-5 shrink-0 ${SEMANTIC_TONE_CLASSES[tone].icon}`} />
      <div className="min-w-0">
        <Text variant="captionStrong" tone={tone}>Private AI automation</Text>
        <Text variant="bodyStrong" tone="primary">{title}</Text>
        <Text variant="caption" className="mt-1">{description}</Text>
      </div>
    </Card>
  );
}
