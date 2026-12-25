import type { ControllerHumanProfile } from "@instafy/sdk/human-profiles";
import { resolveControllerRequestContext, runtimeControllerEnabled } from "../services/runtimeController/core";
import { CONTROLLER_READ_BUDGET_MS, createControllerRequestBudget } from "../services/runtimeController/readBudget";
import type { UserProfile } from "./ProfileProvider";

/** The signed-in person's own token, asked for only when there is a controller to send it to. */
type OwnAccessToken = () => Promise<string | null>;

/**
 * Reads the signed-in person's profile from the controller's `/me/profile`, or
 * replaces it there with `save`. Null when the controller didn't do it, for
 * whatever reason (Studio's app log has the status), so that the caller can go
 * to Supabase as it did before there was a route. Null too when nobody, or
 * someone else, is signed in by now, and when Studio was linked to a controller
 * at another address: that one never gets the person's token.
 */
async function requestOwnProfile(accessToken: OwnAccessToken, save?: UserProfile): Promise<Response | null> {
  if (!runtimeControllerEnabled) return null;
  const token = await accessToken();
  if (!token) return null;
  const context = await resolveControllerRequestContext(token);
  if (!context.baseUrl || context.accessToken !== token) return null;
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  const body = save && JSON.stringify({ displayName: save.fullName, avatarUrl: save.avatarUrl, bio: save.bio });
  // Until the answer starts. A save carries the photo, so it gets a second more for every 100 KB.
  const budget = createControllerRequestBudget(
    CONTROLLER_READ_BUDGET_MS + (body?.length ?? 0) / 100, "The controller gave no answer in time.",
  );
  try {
    const response = await budget.wait(() => fetch(`${context.baseUrl}/me/profile`, {
      ...(body
        ? { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body }
        : { method: "GET", headers }),
      signal: budget.signal,
    }));
    return response.ok ? response : null;
  } catch {
    return null;
  } finally {
    budget.dispose();
  }
}

/** The person's profile, or null. The controller makes it on the first read. */
export async function readOwnProfile(accessToken: OwnAccessToken): Promise<UserProfile | null> {
  const response = await requestOwnProfile(accessToken);
  const kept: ControllerHumanProfile | null = response && await response.json().catch(() => null);
  // Other JSON is not the route's answer. Shown as an empty profile, it would be saved over the real one.
  if (!kept || ![kept.displayName, kept.avatarUrl, kept.bio]
    .every((field) => field === null || typeof field === "string")) return null;
  return { fullName: kept.displayName, avatarUrl: kept.avatarUrl, bio: kept.bio };
}

/** Saves all of the profile. False when the controller didn't. */
export async function saveOwnProfile(accessToken: OwnAccessToken, profile: UserProfile): Promise<boolean> {
  return (await requestOwnProfile(accessToken, profile))?.status === 204;
}
