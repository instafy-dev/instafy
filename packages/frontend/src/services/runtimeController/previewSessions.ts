import { isRecord } from "../../utils/isRecord";
import { isUUID } from "../../utils/uuid";
import { isPreviewGeneration, previewPath, previewRequest } from "./previews";

export type PreviewSessionMember = {
  userId: string;
  name: string;
  status: "invited" | "joined" | "declined" | "left";
  sharing: boolean;
};

/** The conversation can discover invitations without ever requesting a location. */
export type PreviewSession = {
  sessionId: string;
  previewId: string;
  previewGeneration: string;
  previewTitle: string;
  conversationId: string;
  organizerUserId: string;
  createdAt: string;
  expiresAt: string;
  members: PreviewSessionMember[];
};

type Position = {
  latitude: number;
  longitude: number;
  accuracy: number;
  heading: number | null;
  activity: string;
};

export type PreviewSessionPeer = Position & { userId: string; ageMs: number };
/** A single reading for a visible preview. Never cache or persist peers or shareId. */
export type PreviewSessionSnapshot = {
  session: PreviewSession | null;
  peers: PreviewSessionPeer[];
  expiredPeerIds?: string[];
  shareId: string | null;
  /** Controller time from receiving this request until sampling the peers. */
  snapshotElapsedMs?: number;
};
export type PreviewSessionAction =
  | { op: "invite"; conversationId: string; previewGeneration: string; inviteeUserIds: string[] }
  | { op: "reinvite"; sessionId: string; inviteeUserIds: string[] }
  | { op: "join" | "decline" | "leave" | "end" | "share"; sessionId: string }
  | { op: "pause"; sessionId: string; shareId: string }
  | ({ op: "fix"; sessionId: string; shareId: string; sampleAgeMs?: number } & Position);

export const PREVIEW_SESSION_EVENT = "instafy:preview-session";
export type PreviewSessionEventDetail = {
  projectId: string; conversationId: string; previewId: string;
  action?: "invite" | "join"; notificationEventId?: string;
};

/** A targeted invalidation only. Access, identity and the roster come from a fresh read. */
export function mapPreviewSessionEvent(projectId: string, conversationId: string | null | undefined, data: unknown): PreviewSessionEventDetail | null {
  if (!isRecord(data) || !validId(data.previewId) || !validId(data.conversationId) ||
    (conversationId && conversationId !== data.conversationId)) return null;
  const scope = { projectId, conversationId: data.conversationId, previewId: data.previewId };
  if ((data.action === "invite" || data.action === "join") && validId(data.notificationEventId)) {
    return { ...scope, action: data.action, notificationEventId: data.notificationEventId };
  }
  return scope;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && isUUID(value) && value === value.trim();
}

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, 120) : fallback;
}

function readMember(value: unknown): PreviewSessionMember | null {
  if (!isRecord(value) || !validId(value.userId)) return null;
  const { userId, status } = value;
  if (status !== "joined" && status !== "invited" && status !== "left" && status !== "declined") return null;
  return { userId, name: label(value.name, "Teammate"), status, sharing: status === "joined" && value.sharing === true };
}

function readSession(value: unknown): PreviewSession | null {
  if (!isRecord(value)) return null;
  const { sessionId, previewId, previewGeneration, conversationId, organizerUserId, createdAt, expiresAt } = value;
  if (!validId(sessionId) || !validId(previewId) || !isPreviewGeneration(previewGeneration) || !validId(conversationId) || !validId(organizerUserId) ||
    typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
    typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) ||
    !Array.isArray(value.members)) return null;
  const members = value.members.map(readMember).filter((member): member is PreviewSessionMember => !!member);
  if (!members.some(member => member.userId === organizerUserId && member.status === "joined")) return null;
  return { sessionId, previewId, previewGeneration, previewTitle: label(value.previewTitle, "Preview"),
    conversationId, organizerUserId, createdAt, expiresAt, members };
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && value >= min && value <= max;
}

function readPeer(value: unknown, session: PreviewSession): PreviewSessionPeer | null {
  if (!isRecord(value)) return null;
  const { userId, latitude, longitude, accuracy, heading, activity, ageMs } = value;
  if (!validId(userId) || !session.members.some(member => member.userId === userId && member.sharing) ||
    !inRange(latitude, -90, 90) || !inRange(longitude, -180, 180) || !inRange(accuracy, 0, 100) ||
    (heading !== null && (!inRange(heading, 0, 360) || heading === 360)) ||
    typeof activity !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(activity) ||
    !inRange(ageMs, 0, 7999)) return null;
  return { userId, latitude, longitude, accuracy, heading, activity, ageMs };
}

function readSnapshot(value: unknown, previewId: string, action?: PreviewSessionAction): PreviewSessionSnapshot {
  if (!isRecord(value)) throw new Error("Couldn’t read this session.");
  if (value.session === null) return { session: null, peers: [], shareId: null };
  const session = readSession(value.session);
  if (!session || session.previewId !== previewId ||
    (action?.op === "invite" && (session.conversationId !== action.conversationId || session.previewGeneration !== action.previewGeneration)) ||
    (action && action.op !== "invite" && session.sessionId !== action.sessionId)) {
    throw new Error("This session is no longer available.");
  }
  const peers = Array.isArray(value.peers)
    ? value.peers.map(peer => readPeer(peer, session)).filter((peer): peer is PreviewSessionPeer => !!peer) : [];
  // Only the controller can distinguish an expired position from a pause.
  const expired = new Set(Array.isArray(value.expiredPeerIds) ? value.expiredPeerIds : []);
  const expiredPeerIds = session.members
    .filter(m => m.status === "joined" && !m.sharing && expired.has(m.userId))
    .map(m => m.userId);
  const { snapshotElapsedMs } = value;
  return { session, peers, ...(expiredPeerIds.length > 0 && { expiredPeerIds }),
    ...(typeof snapshotElapsedMs === "number" && Number.isSafeInteger(snapshotElapsedMs) && snapshotElapsedMs >= 0 && { snapshotElapsedMs }),
    shareId: action?.op === "share" && validId(value.shareId) ? value.shareId : null };
}

export async function listPreviewSessions(projectId: string, conversationId: string, signal?: AbortSignal): Promise<PreviewSession[]> {
  const path = `/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(conversationId)}/shared-sessions`;
  const value = await previewRequest(path, "GET", "Couldn’t load shared sessions.", { signal });
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error("Couldn’t read shared sessions.");
  return value.sessions.map(readSession).filter((session): session is PreviewSession => session?.conversationId === conversationId);
}

export async function getPreviewSession(projectId: string, previewId: string, signal?: AbortSignal, beforeSend?: () => void): Promise<PreviewSessionSnapshot> {
  const path = previewPath(projectId, previewId, "/shared-session");
  return readSnapshot(await previewRequest(path, "GET", "Couldn’t load this session.", { signal, beforeSend }), previewId);
}

export async function updatePreviewSession(projectId: string, previewId: string, action: PreviewSessionAction,
  options: { signal?: AbortSignal; keepalive?: boolean; beforeSend?: () => void } = {}): Promise<PreviewSessionSnapshot> {
  const path = previewPath(projectId, previewId, "/shared-session");
  const value = await previewRequest(path, "POST", "Couldn’t update this session.", { ...options, body: action });
  return readSnapshot(value, previewId, action);
}
