import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  INITIAL_SHARED_BROWSER_COLLABORATION_CLIENT_STATE,
  createSharedBrowserCollaborationCursorMessage,
  createSharedBrowserCollaborationHeartbeatMessage,
  createSharedBrowserCollaborationJoinMessage,
  normalizeSharedBrowserCollaborationCursor,
  parseSharedBrowserCollaborationServerMessage,
  reduceSharedBrowserCollaborationClientState,
  type SharedBrowserCollaborationClientMessage,
  type SharedBrowserCollaborationCursor,
} from "./sharedBrowserCollaboration";

const COLLABORATION_HEARTBEAT_INTERVAL_MS = 4_000;
const COLLABORATION_CURSOR_INTERVAL_MS = 50;
const COLLABORATION_RECONNECT_MAX_DELAY_MS = 5_000;

function openWebSocket(socket: WebSocket | null): socket is WebSocket {
  return Boolean(socket && socket.readyState === WebSocket.OPEN);
}

export function useSharedBrowserCollaboration({
  active,
  connectionKey,
  pageId,
  sessionId,
  wsUrl,
}: {
  active: boolean;
  connectionKey: string | null;
  pageId: string | null;
  sessionId: string;
  wsUrl: string | null;
}) {
  const [client, dispatch] = useReducer(
    reduceSharedBrowserCollaborationClientState,
    INITIAL_SHARED_BROWSER_COLLABORATION_CLIENT_STATE,
  );
  const socketRef = useRef<WebSocket | null>(null);
  const rotate = useRef<((url: string) => void) | null>(null);
  const enabled = Boolean(active && connectionKey && wsUrl && sessionId.trim());
  const pageIdRef = useRef(pageId);
  const pendingCursorRef = useRef<SharedBrowserCollaborationCursor | null>(null);
  const cursorTimerRef = useRef<number | null>(null);
  const lastCursorSentAtRef = useRef(0);
  pageIdRef.current = pageId;

  const send = useCallback((message: SharedBrowserCollaborationClientMessage): boolean => {
    const socket = socketRef.current;
    if (!openWebSocket(socket)) {
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  useEffect(() => {
    if (!enabled) {
      socketRef.current = null;
      dispatch({ type: "reset", status: "idle" });
      return;
    }

    let disposed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let candidate: WebSocket | null = null;
    let requestedWsUrl = "";

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) {
        return;
      }
      reconnectAttempt += 1;
      const delayMs = Math.min(500 * 2 ** Math.min(reconnectAttempt, 4), COLLABORATION_RECONNECT_MAX_DELAY_MS);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (disposed) {
        return;
      }
      if (!socketRef.current) {
        dispatch({ type: "reset", status: "connecting" });
      }
      let socket: WebSocket;
      try {
        socket = new WebSocket(requestedWsUrl);
      } catch {
        if (!socketRef.current) {
          dispatch({ type: "socket-error", message: "Shared Browser collaboration is reconnecting." });
        }
        scheduleReconnect();
        return;
      }
      if (socketRef.current) candidate = socket;
      else socketRef.current = socket;

      const isCurrent = () => !disposed && (socketRef.current === socket || candidate === socket);

      socket.addEventListener("open", () => {
        if (!isCurrent()) {
          return;
        }
        reconnectAttempt = 0;
        if (socketRef.current === socket) {
          dispatch({ type: "socket-open" });
        }
        socket.send(
          JSON.stringify(
            createSharedBrowserCollaborationJoinMessage(sessionId, pageIdRef.current),
          ),
        );
      });
      socket.addEventListener("message", (event) => {
        if (!isCurrent()) {
          return;
        }
        const message = parseSharedBrowserCollaborationServerMessage(event.data);
        if (!message) {
          // Authoritative state that does not match the bounded wire contract
          // cannot safely preserve a stale "you control" decision. Clear all
          // local authority before reconnecting with a fresh signed socket.
          dispatch({
            type: "socket-error",
            message: "Shared Browser collaboration received invalid state and is reconnecting.",
          });
          socket.close(4002, "invalid collaboration state");
          return;
        }
        if (candidate === socket) {
          if (message.type !== "welcome") return;
          const predecessor = socketRef.current;
          socketRef.current = socket;
          candidate = null;
          dispatch({ type: "socket-open" });
          // The origin has now replaced the old connection for this exact
          // signed participant. Closing it without `leave` preserves the
          // participant and any control/request state.
          predecessor?.close(1000, "collaboration token rotated");
        }
        dispatch({ type: "server-message", message });
      });
      socket.addEventListener("error", () => {
        if (!disposed && socketRef.current === socket) {
          dispatch({ type: "socket-error", message: "Shared Browser collaboration is reconnecting." });
        }
      });
      socket.addEventListener("close", () => {
        if (!isCurrent()) {
          return;
        }
        if (candidate === socket) {
          candidate = null;
        } else {
          socketRef.current = null;
          dispatch({ type: "reset", status: "connecting" });
          if (candidate) return;
        }
        scheduleReconnect();
      });
    };

    // Keep the participant's listeners and control messages alive while a
    // fresh token is joining. Only a welcome transfers that responsibility.
    rotate.current = (url) => {
      requestedWsUrl = url;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      reconnectAttempt = 0;
      const superseded = candidate;
      candidate = null;
      superseded?.close(1000, "collaboration token rotation superseded");
      const current = socketRef.current;
      if (current && current.readyState !== WebSocket.OPEN) {
        socketRef.current = null;
        current.close(1000, "collaboration token rotated");
      }
      connect();
    };

    // A page that unloads (a reload, or its tab closing) leaves the browser
    // as an unmount does, so control it held is free at once and the same
    // person's reloaded Studio takes it when it joins. A connection that only
    // drops (a short Wi-Fi loss) keeps the origin's grace, and with it the
    // control, until it reconnects.
    const leaveParticipant = () => {
      const socket = socketRef.current;
      if (openWebSocket(socket)) socket.send(JSON.stringify({ type: "leave" } satisfies SharedBrowserCollaborationClientMessage));
    };
    window.addEventListener("pagehide", leaveParticipant);

    return () => {
      disposed = true;
      window.removeEventListener("pagehide", leaveParticipant);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      rotate.current = null;
      leaveParticipant();
      candidate?.close(1000, "collaboration inactive");
      socketRef.current?.close(1000, "collaboration inactive");
      socketRef.current = null;
    };
  }, [enabled, connectionKey, sessionId]);

  useEffect(() => {
    if (wsUrl) rotate.current?.(wsUrl);
  }, [enabled, connectionKey, sessionId, wsUrl]);

  useEffect(() => {
    if (!enabled) return;
    const heartbeat = () => send(createSharedBrowserCollaborationHeartbeatMessage(pageId));
    heartbeat();
    const intervalId = window.setInterval(heartbeat, COLLABORATION_HEARTBEAT_INTERVAL_MS);
    return () => {
      window.clearInterval(intervalId);
      pendingCursorRef.current = null;
      if (cursorTimerRef.current !== null) window.clearTimeout(cursorTimerRef.current);
      cursorTimerRef.current = null;
    };
  }, [enabled, connectionKey, sessionId, pageId, send]);

  const publishCursor = useCallback(
    (cursor: SharedBrowserCollaborationCursor) => {
      const normalized = normalizeSharedBrowserCollaborationCursor(cursor);
      if (!normalized || !enabled || !pageIdRef.current) {
        return;
      }
      pendingCursorRef.current = normalized;

      const flush = () => {
        cursorTimerRef.current = null;
        const pending = pendingCursorRef.current;
        const currentPageId = pageIdRef.current;
        pendingCursorRef.current = null;
        if (!pending || !currentPageId) {
          return;
        }
        if (send(createSharedBrowserCollaborationCursorMessage(currentPageId, pending))) {
          lastCursorSentAtRef.current = Date.now();
        }
      };

      const elapsed = Date.now() - lastCursorSentAtRef.current;
      if (elapsed >= COLLABORATION_CURSOR_INTERVAL_MS && cursorTimerRef.current === null) {
        flush();
        return;
      }
      if (cursorTimerRef.current === null) {
        cursorTimerRef.current = window.setTimeout(
          flush,
          Math.max(0, COLLABORATION_CURSOR_INTERVAL_MS - elapsed),
        );
      }
    },
    [enabled, send],
  );

  return {
    client,
    publishCursor,
    requestControl: () => send({ type: "requestControl" }),
    takeControl: () => send({ type: "takeControl" }),
    releaseControl: () => send({ type: "releaseControl" }),
    grantControl: (participantId: string) => {
      const normalized = participantId.trim();
      return normalized ? send({ type: "grantControl", participantId: normalized }) : false;
    },
  };
}
