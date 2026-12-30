import { isUUID } from "../utils/uuid";
import type { SubmitControllerBugReportResult } from "./runtimeController/bugReports";

export function supportReceipt({ id, createdAt }: SubmitControllerBugReportResult): string | null {
  if (!isUUID(id) || id !== id.trim() || typeof createdAt !== "string") return null;
  const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  if (!timestamp.test(createdAt)) return null;
  // Reject invalid calendar days without rounding the original timestamp to milliseconds.
  const day = new Date(createdAt.slice(0, 10)).getUTCDate();
  if (day !== Number(createdAt.slice(8, 10))) return null;
  return JSON.stringify({ id, createdAt });
}

interface ReceiptRequest {
  reporterId: string;
  projectId: string | null;
  reproductionSha256: string;
  signal: AbortSignal;
}

type ReceiptClaim = ReceiptRequest & {
  claimed: boolean;
  finish: (receipt: string | null) => void;
};

let pending: ReceiptClaim | undefined;

/** For a trusted Studio bridge with a live invitation. No history or replay. */
export function waitForAutomationReportReceipt(request: ReceiptRequest): Promise<string | null> {
  return reserveAutomationReportReceipt(request) ?? Promise.resolve(null);
}

// A bridge may invite the user only after obtaining the exclusive slot.
export function reserveAutomationReportReceipt({
  reporterId, projectId, reproductionSha256, signal,
}: ReceiptRequest): Promise<string | null> | null {
  if (pending || !reporterId || signal.aborted || !/^[a-f0-9]{64}$/.test(reproductionSha256)) {
    return null;
  }
  return new Promise((resolve) => {
    const cancel = () => claim.finish(null);
    const claim: ReceiptClaim = {
      reporterId, projectId, reproductionSha256, signal, claimed: false,
      finish(receipt) {
        if (pending !== claim) return;
        pending = undefined;
        signal.removeEventListener("abort", cancel);
        resolve(signal.aborted ? null : receipt);
      },
    };
    pending = claim;
    signal.addEventListener("abort", cancel, { once: true });
  });
}

// Bind before the first await in the form. Never match a later invitation
// to an older request. Receipt delivery cannot affect the submission itself.
export function prepareAutomationReportReceipt(
  reporterId: string,
  projectId: string | null,
  steps: string,
  isUserSessionCurrent: (userId: string) => boolean,
) {
  const claim = pending;
  if (!claim || claim.claimed || claim.reporterId !== reporterId || claim.projectId !== projectId || !steps) return;
  // Joining the automation requires a match before sending. A typo must
  // leave the original invitation available for correction.
  const matches = async () => {
    try {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(steps));
      const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
      return hex === claim.reproductionSha256;
    } catch {
      return false;
    }
  };
  return {
    matches,
    claim() {
      if (pending !== claim || claim.claimed || claim.signal.aborted) return;
      claim.claimed = true;
      return async (result: SubmitControllerBugReportResult | null) => {
        try {
          const receipt = result && supportReceipt(result);
          if (!receipt || claim.signal.aborted) return claim.finish(null);
          claim.finish(await matches() && isUserSessionCurrent(reporterId) ? receipt : null);
        } catch {
          claim.finish(null);
        }
      };
    },
  };
}
