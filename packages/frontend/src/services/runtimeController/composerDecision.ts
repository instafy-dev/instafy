import { canStoreText, hasDraftPrefix } from "../../conversations/chatDraft";
import { controllerJsonRequest } from "./client";
import { controllerBaseUrl, resolveControllerRequestContext, runtimeControllerEnabled } from "./core";

const reasons = [
  "credential_required", "credential_rejected", "insufficient_credits", "rate_limited", "proxy_unavailable",
] as const;

export type ComposerIntent = "revision" | "request";
export type ComposerSegment = { prefix: string; recipient: number; intent: ComposerIntent };
export type ComposerPrediction = { insert: string; recipient?: number; intent?: "request" };

export type ComposerDecision =
  | { decision: "send"; prefix: string; recipient?: number; intent?: ComposerIntent; additional?: ComposerSegment[]; prediction?: ComposerPrediction }
  | { decision: "clarify" }
  | { decision: "wait"; prediction?: ComposerPrediction }
  | { decision: "unavailable"; reason?: typeof reasons[number] };

function validIndex(index: unknown, count: number): index is number {
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < count;
}

// Joint checks use word ends even when punctuation appears inside a word.
function startsWithWords(text: string, prefix: string): boolean {
  return text.startsWith(prefix) && /\S$/u.test(prefix) &&
    (text === prefix || /\s/u.test(text[prefix.length]));
}

function readAdditional(raw: unknown, remainder: string, count: number) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 2) return null;
  const segments: ComposerSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 3) return null;
    const { prefix, recipient, intent } = item;
    // Advance only through the intervening whitespace and the exact
    // approved text. Never search ahead for a later matching substring.
    const next = remainder.trimStart();
    if (typeof prefix !== "string" || !startsWithWords(next, prefix) ||
        !validIndex(recipient, count) || intent !== "request") return null;
    segments.push({ prefix, recipient, intent });
    remainder = next.slice(prefix.length);
  }
  return { segments, remainder };
}

// A prediction can only extend the unfinished tail. It cannot change any
// approved words, supply a new message or steer an existing turn.
function readPrediction(raw: unknown, prefix: string, remainder: string, count?: number): ComposerPrediction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !remainder.trim()) return null;
  const { insert, recipient, intent } = raw as Record<string, unknown>;
  if (typeof insert !== "string" || !insert.trim() || [...insert].length > 120) return null;
  const completed = prefix + insert;
  if ([...completed].length > 2000 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}@＠﹫`]/u.test(completed) ||
      remainder.trimStart().startsWith("/") || !canStoreText(completed)) return null;

  const fields = Object.keys(raw).length;
  if (fields === 1) return { insert };
  if (intent !== "request") return null;
  if (count === undefined) return fields === 2 ? { insert, intent } : null;
  return fields === 3 && validIndex(recipient, count) ? { insert, recipient, intent } : null;
}

// A draft check is advisory. Only the exact original prefix is eligible for
// preview, never a rewrite, a continuation or a copy of the previous message.
export async function requestComposerDecision({
  projectId, prefix, suffix, recent, credentialId, signal, wholeRequest, candidates, defaultCandidate, classifyIntent, multiRequest, predict,
  confirmPrefix, confirmRecipient,
}: {
  projectId: string;
  prefix: string;
  suffix: string;
  recent?: string;
  credentialId: string;
  signal: AbortSignal;
  wholeRequest?: boolean;
  candidates?: readonly string[];
  defaultCandidate?: number;
  classifyIntent?: boolean;
  multiRequest?: boolean;
  predict?: boolean;
  confirmPrefix?: string;
  confirmRecipient?: number;
}): Promise<ComposerDecision> {
  if (signal.aborted || !projectId.trim() || !credentialId.trim()) return { decision: "unavailable" };
  // Indices belong to this exact order, including while the session resolves.
  if (candidates !== undefined && (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > 12)) {
    return { decision: "unavailable" };
  }
  const roster = candidates && [...candidates];
  if (roster?.some(label => typeof label !== "string" || !label.trim() || [...label].length > 160 || /[\p{Cc}\p{Cs}]/u.test(label)) ||
      (defaultCandidate !== undefined && !validIndex(defaultCandidate, roster?.length ?? 0))) {
    return { decision: "unavailable" };
  }
  const joint = !!roster && wholeRequest === false && suffix === "";
  const confirming = confirmPrefix !== undefined || confirmRecipient !== undefined;
  if (confirming && (
    typeof confirmPrefix !== "string" || !startsWithWords(prefix, confirmPrefix) ||
    !prefix.slice(confirmPrefix.length).trim() || suffix !== "" || wholeRequest === true ||
    classifyIntent !== true || predict || multiRequest ||
    (roster ? !joint || !validIndex(confirmRecipient, roster.length) : confirmRecipient !== undefined)
  )) return { decision: "unavailable" };
  let batch = joint && classifyIntent === true && multiRequest === true;
  let predicting = predict === true && classifyIntent === true && suffix === "" && wholeRequest !== true && (!roster || joint);
  const canRetrySchema = batch || predicting || confirming;
  if (canRetrySchema && (!runtimeControllerEnabled || !controllerBaseUrl)) return { decision: "unavailable" };
  const requestContext = canRetrySchema ? await resolveControllerRequestContext(null) : undefined;
  const stale = () => signal.aborted || (roster && (roster.length !== candidates?.length ||
    roster.some((label, i) => label !== candidates[i])));
  if (stale()) return { decision: "unavailable" };
  const check = (withConfirmation = confirming) => controllerJsonRequest<Record<string, unknown>>({
    requestContext,
    path: `/projects/${encodeURIComponent(projectId)}/composer/decision`,
    body: {
      prefix, suffix, recent, credentialId, wholeRequest, candidates: roster, defaultCandidate,
      classifyIntent: classifyIntent || undefined,
      multiRequest: batch || undefined,
      predict: predicting || undefined,
      ...(withConfirmation ? { confirmPrefix, confirmRecipient } : {}),
    },
    signal,
    fallbackError: "Unable to check draft",
  });
  let result = await check();
  // Old controllers reject unknown fields before inference. Only that
  // explicit schema rejection can retry once, on the same connection.
  if (!result.success && !stale() && result.error.startsWith("Unable to check draft (422): Failed to deserialize the JSON body")) {
    const oldBatch = batch && result.error.includes("unknown field `multiRequest`");
    const oldConfirmation = confirming && (result.error.includes("unknown field `confirmPrefix`") ||
      (confirmRecipient !== undefined && result.error.includes("unknown field `confirmRecipient`")));
    if (oldConfirmation || oldBatch || (predicting && result.error.includes("unknown field `predict`"))) {
      if (oldBatch) batch = false;
      predicting = false;
      result = await check(false);
    }
  }
  if (!result.success || stale()) return { decision: "unavailable" };
  const reply = result.value;
  const hasPrediction = reply && Object.hasOwn(reply, "prediction");
  if (hasPrediction && (!predicting || (reply.decision !== "wait" && reply.decision !== "send"))) {
    return { decision: "unavailable" };
  }
  if (roster && reply?.decision === "clarify") return confirming ? { decision: "wait" } : { decision: "clarify" };
  if (reply?.decision === "send" && typeof reply.prefix === "string" &&
      hasDraftPrefix(prefix, reply.prefix) && hasDraftPrefix(prefix + suffix, reply.prefix)) {
    // The classification belongs to this exact prefix and recipient. An older
    // controller's approval alone cannot authorize an automatic follow-up.
    const send: ComposerDecision = { decision: "send", prefix: reply.prefix };
    if (classifyIntent) {
      if (reply.intent !== "revision" && reply.intent !== "request") return { decision: "unavailable" };
      send.intent = reply.intent;
    }
    let remainder = prefix.slice(reply.prefix.length);
    if (batch && roster && Object.hasOwn(reply, "additional")) {
      // Revisions need a fresh decision bound to an existing turn.
      if (send.intent !== "request") return { decision: "unavailable" };
      const additional = readAdditional(reply.additional, remainder, roster.length);
      if (!additional) return { decision: "unavailable" };
      send.additional = additional.segments;
      remainder = additional.remainder;
    }
    if (hasPrediction) {
      if (send.intent !== "request" || !startsWithWords(prefix, reply.prefix)) return { decision: "unavailable" };
      const prediction = readPrediction(reply.prediction, prefix, remainder, roster?.length);
      if (!prediction) return { decision: "unavailable" };
      send.prediction = prediction;
    }
    if (Object.keys(reply).some(key => key !== "recipient" && !Object.hasOwn(send, key))) {
      return { decision: "unavailable" };
    }
    // Even a full check on an older controller can confirm only the
    // request and recipient already previewed in the editor.
    if (confirming && (send.prefix !== confirmPrefix || send.intent !== "request" ||
        reply.recipient !== confirmRecipient)) return { decision: "wait" };
    if (roster && validIndex(reply.recipient, roster.length)) {
      const eligible = joint ? startsWithWords(prefix, reply.prefix) : reply.prefix === prefix;
      if (eligible) return { ...send, recipient: reply.recipient };
    }
    if (!roster && reply.recipient === undefined && (!wholeRequest || reply.prefix === prefix)) {
      return send;
    }
  }
  if (reply?.decision === "wait") {
    if (!hasPrediction) return { decision: "wait" };
    const prediction = readPrediction(reply.prediction, prefix, prefix, roster?.length);
    return prediction && Object.keys(reply).length === 2 ? { decision: "wait", prediction } : { decision: "unavailable" };
  }
  const reason = reply?.decision === "unavailable" && reasons.find(item => item === reply.reason);
  return reason ? { decision: "unavailable", reason } : { decision: "unavailable" };
}
