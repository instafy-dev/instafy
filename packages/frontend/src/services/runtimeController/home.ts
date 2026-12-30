import { accountSwitchingAvailable, currentAccountSlot, isAccountSignedIn, isCurrentAccountSelected } from "../../auth/session";
import { ControllerApiError, isAccountSwitchingAllowed, readControllerApiError } from "./core";
import { isUUID } from "../../utils/uuid";
import { pinnedRequestContext } from "./pinnedRequest";

export interface HomeAccount {
  expectedUserId: string;
  accessToken: string;
  isCurrent: () => boolean;
}

export function homeAccount(expectedUserId: string, accessToken: string, current: () => boolean): HomeAccount {
  return {
    expectedUserId, accessToken,
    isCurrent: () => current() && isCurrentAccountSelected() && isAccountSwitchingAllowed() &&
      (!accountSwitchingAvailable || isAccountSignedIn({ slot: currentAccountSlot, userId: expectedUserId })),
  };
}

export interface HomeChat {
  userId: string;
  projectId: string;
  conversationId: string;
  isPersonalHome?: boolean;
}

export interface SpaceConnection {
  id: string;
  targetProjectId: string;
  targetName: string | null;
  includeReviews: boolean;
}

// Neither a controller override nor a change of login may substitute a
// different account's credentials during an open or a permission change.
async function request(account: HomeAccount, path: string, method = "GET", body?: object) {
  const { baseUrl } = await pinnedRequestContext(account.accessToken, account);
  if (!baseUrl || !path.startsWith("/") || !account.isCurrent()) throw new Error("Account unavailable");
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      authorization: `Bearer ${account.accessToken}`,
      accept: "application/json",
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    // Surface the provisioning code only. Neither the raw message nor details
    // should travel to a toast after a failed permission check.
    const message = "Home request failed";
    const code = method === "POST" && path === "/me/home" && (response.status === 403 || response.status === 409)
      ? (await readControllerApiError(response, message)).code : null;
    throw new ControllerApiError({ status: response.status, code, message, details: null });
  }
  const result = await response.json() as Record<string, unknown>;
  if (!account.isCurrent()) throw new Error("Account changed");
  return result;
}

function readHome(value: unknown, account: HomeAccount): HomeChat {
  const chat = value as HomeChat;
  if (chat?.userId !== account.expectedUserId || !isUUID(chat.projectId) || !isUUID(chat.conversationId)) {
    throw new Error("Unexpected Home chat");
  }
  return chat;
}

export async function getHomeChat(account: HomeAccount) {
  const { home, personalSpace } = await request(account, "/me/home");
  // An older controller can still open its saved chat, but cannot create
  // a dedicated space. Never infer support from a project name.
  const chat = home === null ? null : readHome(home, account);
  if (personalSpace === true && chat && typeof chat.isPersonalHome !== "boolean") {
    throw new Error("Missing Home space identity");
  }
  return { home: chat, personalSpace: personalSpace === true };
}

export async function openHomeChat(account: HomeAccount, confirmLastSlot = false) {
  const result = await request(account, "/me/home", "POST", {
    userId: account.expectedUserId,
    ...(confirmLastSlot && { confirmLastSlot: true }),
  });
  const chat = readHome(result, account);
  if (chat.isPersonalHome !== true) throw new Error("Unexpected Home space");
  return chat;
}

function connectionsPath(projectId: string) {
  if (!isUUID(projectId)) throw new Error("Invalid space");
  return `/projects/${encodeURIComponent(projectId)}/connections`;
}

function isConnection(value: unknown): value is SpaceConnection {
  const item = value as SpaceConnection;
  return isUUID(item?.id) && isUUID(item.targetProjectId) && typeof item.includeReviews === "boolean" &&
    (typeof item.targetName === "string" || item.targetName === null);
}

export async function listSpaceConnections(account: HomeAccount, projectId: string) {
  const { connections } = await request(account, connectionsPath(projectId));
  if (!Array.isArray(connections) || !connections.every(isConnection)) throw new Error("Unexpected connections");
  return connections;
}

export async function connectSpace(
  account: HomeAccount, projectId: string, targetProjectId: string, includeReviews: boolean, requestMessageId?: string,
) {
  const item = await request(account, connectionsPath(projectId), "POST", { targetProjectId, includeReviews, requestMessageId });
  if (!isConnection(item) || item.targetProjectId !== targetProjectId || item.includeReviews !== includeReviews) {
    throw new Error("Unexpected connection");
  }
  return item;
}

export async function disconnectSpace(account: HomeAccount, projectId: string, id: string) {
  const path = `${connectionsPath(projectId)}/${encodeURIComponent(id)}`;
  const result = await request(account, path, "DELETE");
  if (result.revoked !== true) throw new Error("Unconfirmed removal");
}

export async function verifyConnectedChat(account: HomeAccount, source: string, target: string, chat: string) {
  if (!isUUID(target) || !isUUID(chat) || source === target) throw new Error("Invalid connected chat");
  const path = `${connectionsPath(source)}/${encodeURIComponent(target)}/chats/${encodeURIComponent(chat)}`;
  const link = await request(account, path);
  if (link.projectId !== target || link.conversationId !== chat) throw new Error("Chat changed");
}
