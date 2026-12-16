import { createContext } from "react";
import type { FrontendModelActionContribution, FrontendPhotoScannerContribution } from "./frontendFeatureModule";

/** Present only while this file is the selected surface of a saved chat. */
export const ModelConversation = createContext<string | null>(null);

// Standalone viewers can run without the application's virtual Vite manifest.
let actions: readonly FrontendModelActionContribution[] = Object.freeze([]);

export function registerModelActions(contributions: readonly FrontendModelActionContribution[]): void {
  actions = Object.freeze([...contributions]);
}

export function getModelActions(): readonly FrontendModelActionContribution[] {
  return actions;
}

let scanner: FrontendPhotoScannerContribution | undefined;

export function registerPhotoScanner(contribution: FrontendPhotoScannerContribution | undefined) {
  scanner = contribution;
}

export function getPhotoScanner() {
  return scanner;
}
