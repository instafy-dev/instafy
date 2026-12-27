import { UUID_PATTERN } from "../../notifications/notificationContract";
import { resolveControllerRequestContext } from "./core";

export interface RequestOwner {
  expectedUserId?: string;
  isCurrent?: () => boolean;
}

// A custom controller may substitute its own credential. Never read or
// acknowledge a different account's events under a retained account's name.
export async function pinnedRequestContext(accessToken: string | null | undefined, owner: RequestOwner) {
  if (!owner.expectedUserId || !UUID_PATTERN.test(owner.expectedUserId) || !accessToken?.trim() || !owner.isCurrent?.()) {
    throw new Error("The account session changed.");
  }
  const context = await resolveControllerRequestContext(accessToken);
  if (!owner.isCurrent() || context.accessToken !== accessToken) {
    throw new Error("The account session changed.");
  }
  return context;
}
