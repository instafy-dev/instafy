import type { FrontendModelActionContribution } from "./frontendFeatureModule";

// Standalone viewers can run without the application's virtual Vite manifest.
let actions: readonly FrontendModelActionContribution[] = Object.freeze([]);

export function registerModelActions(contributions: readonly FrontendModelActionContribution[]): void {
  actions = Object.freeze([...contributions]);
}

export function getModelActions(): readonly FrontendModelActionContribution[] {
  return actions;
}
