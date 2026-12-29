import { Text } from "../../../components/Text";
import { useFreshnessClock } from "../../../extensions/useFreshnessClock";
import { formatRelativeTimestamp } from "../../../utils/time";
import type { ParticipantSubscriptionUsage } from "./chatParticipantsStore";
import { currentUsageWindows, parseSubscriptionUsage, usageTone } from "./subscriptionUsageFormat";

export function UsageWindowRows({ windows, testId }: {
  windows: ReturnType<typeof currentUsageWindows>;
  testId?: string;
}) {
  return windows.map(({ kind, label, reset, remaining }) => (
    <span key={kind} className="flex flex-wrap items-baseline justify-between gap-x-2 pt-0.5"
      data-testid={testId}>
      <Text as="span" variant="caption" tone="muted" className="text-xs">
        {label}{reset ? ` · ${reset}` : ""}
      </Text>{" "}
      <Text as="span" variant="caption" tone={usageTone(remaining)} className="text-xs tabular-nums">
        {remaining}% left
      </Text>
    </span>
  ));
}

function ReportedUsage({ usage }: { usage: ParticipantSubscriptionUsage }) {
  const nowMs = useFreshnessClock();
  const windows = currentUsageWindows(usage, nowMs);
  const captured = usage.capturedAt * 1000;
  const age = captured > 0 && captured <= nowMs ? formatRelativeTimestamp(captured, nowMs) : null;
  return (
    <>
      {windows.length ? <UsageWindowRows windows={windows} /> : "Usage unavailable"}
      {age && (
        <time className="block" dateTime={new Date(captured).toISOString()}>
          Last reported {age}{age === "just now" ? "" : " ago"}
        </time>
      )}
    </>
  );
}

export function ConnectionUsage({ label, usage }: {
  label: string;
  usage?: ParticipantSubscriptionUsage | null;
}) {
  const snapshot = parseSubscriptionUsage(usage);
  return (
    <span role="group" aria-label={`Usage for ${label}`} className="mt-0.5 block max-w-xs text-xs">
      {snapshot ? <ReportedUsage usage={snapshot} /> : "Usage unavailable"}
    </span>
  );
}
