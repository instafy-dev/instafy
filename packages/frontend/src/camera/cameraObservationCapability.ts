import type { CapabilityDefinition } from "@instafy/sdk/capabilities";
import { plainRequest } from "../capabilities/plainRequest";
import {
  CAMERA_OBSERVATION_ACTIONS,
  CAMERA_OBSERVATION_CAPABILITY_ID,
} from "./cameraCapabilityMetadata";
import type { CameraLensId } from "./types";

export interface ResolvedCameraObservationPrompt {
  mode: "single" | "series";
  lens: CameraLensId;
  count: number;
  normalizedPrompt: string;
  summary: string;
}

function stripLeadingMention(prompt: string) {
  return prompt.trim().replace(/^@\S+\s*/u, "");
}

function normalizePrompt(prompt: string) {
  return stripLeadingMention(prompt).toLowerCase().replace(/\s+/gu, " ").trim();
}

function resolveRequestedLens(normalizedPrompt: string): CameraLensId {
  if (/\b(selfie|front)\b/u.test(normalizedPrompt)) {
    return "front";
  }
  if (/\b(external|usb|webcam)\b/u.test(normalizedPrompt)) {
    return "external";
  }
  return "rear";
}

function resolveSeriesCount(normalizedPrompt: string) {
  const mentionsPhotoSeries = /\b(photos?|pictures?|shots?|images?)\b/u.test(normalizedPrompt);
  const explicitCountMatch = normalizedPrompt.match(/\b([2-5])\b/u);
  if (mentionsPhotoSeries && explicitCountMatch) {
    return Number(explicitCountMatch[1]);
  }
  if (
    mentionsPhotoSeries &&
    /\b(series|burst|few|multiple|couple|several)\b/u.test(normalizedPrompt)
  ) {
    return 3;
  }
  return 1;
}

const CAMERA = "(?:(?:the|my|your|front|rear|back|external|usb|phone|phone's) )*(?:camera|webcam)";
const PHOTO =
  "(?:(?:a|an|another|one|more|some|few|couple|several|multiple|of|series|burst|new|quick|fresh|single|front|rear|back|external|usb|webcam|[1-5]) )*" +
  "(?:photos?|pictures?|pics?|images?|selfies?)";
// "My desk" is in front of a camera, "the login page" is not.
const ON_A_SCREEN = "app|browser|chart|code|dashboard|design|error|form|homepage|page|project|screen|site|tab|terminal|ui|website";
const PHOTO_SUBJECT =
  `(?:me|us|this|that|it|(?:my|our|the|this|that) (?!(?:[\\w'-]+ )?(?:${ON_A_SCREEN})\\b)[\\w'-]+(?: [\\w'-]+)?)`;
const CAPTURE_REQUESTS = [
  `(?:(?:use|open) ${CAMERA} (?:to|and) )?(?:take|capture|snap|shoot) (?:(?:me|us) )?${PHOTO}(?: (?:with|from|using) ${CAMERA})?(?: of ${PHOTO_SUBJECT})?`,
  `${PHOTO} (?:with|from) ${CAMERA}`,
].map((request) => new RegExp(`^${request}$`, "u"));

function isCameraCapturePrompt(normalizedPrompt: string) {
  const request = plainRequest(normalizedPrompt);
  return request !== null && CAPTURE_REQUESTS.some((pattern) => pattern.test(request));
}

function formatLensLabel(lens: CameraLensId) {
  if (lens === "front") {
    return "front";
  }
  if (lens === "external") {
    return "external";
  }
  return "rear";
}

export function resolveCameraObservationPrompt(
  prompt: string,
): ResolvedCameraObservationPrompt | null {
  const normalizedPrompt = normalizePrompt(prompt);
  if (!normalizedPrompt || !isCameraCapturePrompt(normalizedPrompt)) {
    return null;
  }

  const lens = resolveRequestedLens(normalizedPrompt);
  const count = resolveSeriesCount(normalizedPrompt);
  const mode = count > 1 ? "series" : "single";
  const lensLabel = formatLensLabel(lens);
  const noun = lens === "front" ? "selfie" : "photo";

  return {
    mode,
    lens,
    count,
    normalizedPrompt,
    summary:
      mode === "series"
        ? `Capture ${count} ${lensLabel} ${noun}${count === 1 ? "" : "s"}`
        : `Capture a ${lensLabel} ${noun}`,
  };
}

export interface ResolvedVisualQuestionPrompt {
  question: string;
  normalizedPrompt: string;
  summary: string;
}

/**
 * Visual questions for the answer_visual_question action. Each is the whole
 * message but for its courtesies (plainRequest), such as "hey camera, what
 * fruit is this?". Plain capture prompts ("take a photo") match none.
 *
 * What the person names is the agent's to look at: "look at this file", "what
 * do you see in the logs?", "tell me what this is for". So is a bare "what is
 * this", which asks about anything. A visual question names a shown object
 * ("what fruit is this"), refers to sight ("what do you see", "look at this",
 * "what am I holding"), or asks to identify "this" ("tell me what this is").
 */
const VISUAL_QUESTIONS = [
  "what (?:(?:kind|sort) of )?(?:fruit|food|object|thing|item) is (?:this|that|it)",
  `what (?:do|can) you see(?: in front of (?:you|me)| (?:in|through|with|from) ${CAMERA})?`,
  "what am i (?:holding|showing)(?: you)?",
  "(?:take a )?look at (?:this|that)",
  "tell me what (?:this|that) is",
].map((question) => new RegExp(`^${question}$`, "u"));

export function resolveVisualQuestionPrompt(
  prompt: string,
): ResolvedVisualQuestionPrompt | null {
  const normalizedPrompt = normalizePrompt(prompt);
  if (!normalizedPrompt) {
    return null;
  }
  const request = plainRequest(normalizedPrompt);
  if (request === null || !VISUAL_QUESTIONS.some((pattern) => pattern.test(request))) {
    return null;
  }
  const question = stripLeadingMention(prompt).replace(/\s+/gu, " ").trim();
  return {
    question: question || normalizedPrompt,
    normalizedPrompt,
    summary: "Look at what you are shown and answer",
  };
}

export const CAMERA_OBSERVATION_CAPABILITY: CapabilityDefinition = {
  id: CAMERA_OBSERVATION_CAPABILITY_ID,
  title: "Camera observation",
  description: "Allows an agent to request a fresh camera capture through an attached provider.",
  actions: CAMERA_OBSERVATION_ACTIONS,
  promptContext: {
    summary:
      "Capture a fresh camera observation when the user explicitly asks for a photo, or asks what a shown object is.",
    instructions: [
      "Use this capability only when the user asks for a new photo, picture, selfie, or short photo series.",
      "Also use it when the user shows an object and asks a visual question like 'what fruit is this' or 'what do you see'.",
      "Keep the response grounded in the captured lens, count, and latest metadata returned by the provider.",
    ],
    constraints: [
      "Do not invent visual analysis that has not been captured yet.",
      "If the request is not clearly asking for a fresh capture, let the normal assistant flow handle it.",
    ],
    examples: [
      "@octo take a photo",
      "@octo capture a front selfie",
      "@octo take 3 rear photos",
      "@octo what fruit is this?",
    ],
  },
};
