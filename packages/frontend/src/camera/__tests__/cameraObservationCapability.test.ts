import { describe, expect, it } from "vitest";
import {
  resolveCameraObservationPrompt,
  resolveVisualQuestionPrompt,
} from "../cameraObservationCapability";

describe("camera observation capability", () => {
  it("parses single-photo prompts", () => {
    expect(resolveCameraObservationPrompt("@octo take a photo")).toMatchObject({
      mode: "single",
      lens: "rear",
      count: 1,
    });
    expect(resolveCameraObservationPrompt("@octo capture a front selfie")).toMatchObject({
      mode: "single",
      lens: "front",
      count: 1,
    });
  });

  it("parses short photo-series prompts", () => {
    expect(resolveCameraObservationPrompt("@octo take 3 rear photos")).toMatchObject({
      mode: "series",
      lens: "rear",
      count: 3,
    });
    expect(resolveCameraObservationPrompt("@octo capture a burst of photos")).toMatchObject({
      mode: "series",
      count: 3,
    });
  });

  it("ignores non-camera prompts", () => {
    expect(resolveCameraObservationPrompt("@octo hello")).toBeNull();
    expect(resolveCameraObservationPrompt("@octo tell me about my camera roll")).toBeNull();
  });

  it.each([
    "take a photo",
    "Can you take a quick picture please?",
    "ok, take another photo now",
    "take a picture of me",
    "take a photo of my desk",
    "take a photo of this plant",
    "take a picture of the whiteboard",
    "take one more photo",
    "take a couple of photos with the front camera",
    "take 3 pictures from the phone camera",
    "use the camera to take a photo",
    "open the webcam and take a selfie",
    "a photo from the rear camera",
  ])("takes %j to the camera", (prompt) => {
    expect(resolveCameraObservationPrompt(prompt)).not.toBeNull();
  });

  it.each([
    "take the images in /public and make a gallery",
    "Take these pictures and put them on the home page",
    "take the photos from the folder and resize them",
    "take a picture of my website and put it in the README",
    "take a picture of our home page",
    "take a picture of the signup form",
    "take a picture of this error message",
    "capture the signup form data and save the image",
    "use the camera icon from the pictures folder",
    "open the camera page and add pictures",
    "build an app where people take selfies",
    "make a photo booth that can take a photo",
    "add a button to take a picture",
    "take a photo\nand show it in a new page called Camera",
  ])("leaves %j to the agent", (prompt) => {
    expect(resolveCameraObservationPrompt(prompt)).toBeNull();
  });

  it("does not treat visual questions as capture prompts", () => {
    expect(resolveCameraObservationPrompt("what fruit is this?")).toBeNull();
    expect(resolveCameraObservationPrompt("hey camera, what do you see?")).toBeNull();
  });
});

describe("visual question prompt matching (answer_visual_question)", () => {
  it("matches the core visual question phrasings", () => {
    expect(resolveVisualQuestionPrompt("what fruit is this?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what food is this?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what object is this?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what do you see?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what can you see?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what am i holding?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("what am I showing you?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("look at this")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("tell me what this is")).not.toBeNull();
  });

  it("does not hijack bare what-is-this prompts about non-visual subjects", () => {
    // Bare "what is this"/"what's this" were removed on purpose: they matched
    // prompts that have nothing to do with the camera.
    expect(resolveVisualQuestionPrompt("what is this error in my logs?")).toBeNull();
    expect(resolveVisualQuestionPrompt("what's this setting for?")).toBeNull();
    expect(resolveVisualQuestionPrompt("what is this song?")).toBeNull();
    expect(resolveVisualQuestionPrompt("what is this?")).toBeNull();
    expect(resolveVisualQuestionPrompt("what's this?")).toBeNull();
  });

  it("tolerates lead-ins before the question", () => {
    expect(resolveVisualQuestionPrompt("hey camera, what fruit is this?")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("@vision ok buddy, look at this!")).not.toBeNull();
    expect(resolveVisualQuestionPrompt("Camera — WHAT DO YOU SEE right now?")).not.toBeNull();
  });

  it.each([
    "what do you see in front of you?",
    "what can you see through the camera?",
    "take a look at this",
    "can you tell me what that is please?",
  ])("takes %j to the camera", (prompt) => {
    expect(resolveVisualQuestionPrompt(prompt)).not.toBeNull();
  });

  it.each([
    "Look at this file and tell me what is missing: README.md",
    "look at this error: TypeError: x is not a function",
    "look at this\n\nTypeError: x is not a function",
    "Can you look at that page again?",
    "take a look at this repo and explain it",
    "What do you see in this picture?",
    "what can you see in the logs?",
    "tell me what this is doing",
    "tell me what that is for",
    "what object is this function returning?",
    "what item is it in the list?",
  ])("leaves %j to the agent", (prompt) => {
    expect(resolveVisualQuestionPrompt(prompt)).toBeNull();
  });

  it("keeps the user question text for the classifier", () => {
    const resolved = resolveVisualQuestionPrompt("@vision hey, what fruit is this?");
    expect(resolved?.question).toBe("hey, what fruit is this?");
    expect(resolved?.normalizedPrompt).toBe("hey, what fruit is this?");
  });

  it("does not match plain photo-capture prompts", () => {
    expect(resolveVisualQuestionPrompt("take a photo")).toBeNull();
    expect(resolveVisualQuestionPrompt("@octo take a photo")).toBeNull();
    expect(resolveVisualQuestionPrompt("@octo capture a front selfie")).toBeNull();
    expect(resolveVisualQuestionPrompt("@octo take 3 rear photos")).toBeNull();
  });

  it("ignores unrelated questions", () => {
    expect(resolveVisualQuestionPrompt("what is the weather today?")).toBeNull();
    expect(resolveVisualQuestionPrompt("@octo hello")).toBeNull();
    expect(resolveVisualQuestionPrompt("")).toBeNull();
  });
});
