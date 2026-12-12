import { PERSISTENT_MODEL_ID } from "../ai/modelDefaults";

// null inherits the usual per-job reasoning effort. Persistent is opt-in.
export type AiReasoningEffort = "minimal" | "low" | "medium" | "high" | "persistent";

export interface AiReasoningOption {
  id: AiReasoningEffort;
  label: string;
}

// Ordered low→high so the menu reads as a natural ramp.
export const REASONING_EFFORT_OPTIONS: AiReasoningOption[] = [
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];

const WITH_PERSISTENT: AiReasoningOption[] = [
  ...REASONING_EFFORT_OPTIONS,
  { id: "persistent", label: "Persistent" },
];

export const PERSISTENT_REASONING_HINT =
  "Persistent can run longer. Choose Stop to end a run. The limit of 50 model requests per job includes supporting calls. Provider charges vary with usage.";

export function reasoningOptions(personalOpenAi: boolean, pinnedModel: string | null) {
  return personalOpenAi && pinnedModel === PERSISTENT_MODEL_ID ? WITH_PERSISTENT : REASONING_EFFORT_OPTIONS;
}

const VALID = new Set<string>(WITH_PERSISTENT.map((option) => option.id));

/** Coerce an arbitrary value to a known effort level, or null if unrecognized. */
export function normalizeReasoningEffort(value: unknown): AiReasoningEffort | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return VALID.has(normalized) ? (normalized as AiReasoningEffort) : null;
}

/** Display label for an effort level (falls back to the raw id). */
export function reasoningEffortLabel(value: AiReasoningEffort): string {
  return WITH_PERSISTENT.find((option) => option.id === value)?.label ?? value;
}
