/* eslint-disable no-restricted-globals */

const CACHE_VERSION = "v5";
const STATIC_CACHE_NAME = `instafy-static-${CACHE_VERSION}`;
const CACHE_PREFIX = "instafy-static-";
const APP_SHELL_URL = "/index.html";
const SW_PUSH_DEBUG_EVENT = "instafy:sw-push-debug";

// Each additional login has a push-only registration. Only the root
// registration owns the app shell. See notificationPresentation.ts.
const pushScope = self.registration?.scope ? new URL(self.registration.scope).pathname : "/";
const pushSuffix = pushScope === "/" ? "" : `:${pushScope}`;

const PRECACHE_URLS = [
  APP_SHELL_URL,
  "/manifest.webmanifest?v=5",
  "/favicon.ico?v=5",
  "/icon.svg?v=5",
  "/icon-32.png?v=5",
  "/apple-touch-icon.png?v=5",
  "/icon-192.png?v=5",
  "/icon-512.png?v=5",
  "/icon-maskable-192.png?v=5",
  "/icon-maskable-512.png?v=5",
  "/icon.png?v=5",
];

function broadcastPush(windows, payload) {
  for (const { client, owner } of windows) {
    if (owner !== "match") continue;
    try { client.postMessage(payload); }
    catch { /* The tab closed. Still show the system notification. */ }
  }
}

function isCacheableAsset(pathname) {
  if (pathname === "/sw.js") {
    return false;
  }
  if (pathname.startsWith("/assets/")) {
    return true;
  }
  return (
    pathname.endsWith(".js") ||
    pathname.endsWith(".css") ||
    pathname.endsWith(".png") ||
    pathname.endsWith(".jpg") ||
    pathname.endsWith(".jpeg") ||
    pathname.endsWith(".svg") ||
    pathname.endsWith(".ico") ||
    pathname.endsWith(".woff2") ||
    pathname.endsWith(".webmanifest")
  );
}

// Only the app shell is kept for offline use. A page served as its own file
// (such as /abuse) is not the shell and must not replace it.
async function isAppShell(response) {
  const type = response.headers.get("Content-Type") ?? "";
  return type.includes("text/html") && (await response.text()).includes('<div id="root">');
}

async function precacheBuildAssets(cache) {
  try {
    const response = await fetch(APP_SHELL_URL, { cache: "reload" });
    if (!response.ok) {
      return;
    }

    const html = await response.text();
    await cache.put(
      APP_SHELL_URL,
      new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    );

    const assetUrls = new Set();
    for (const match of html.matchAll(/(?:href|src)=["'](\/assets\/[^"']+)["']/g)) {
      assetUrls.add(match[1]);
    }

    await Promise.all(
      Array.from(assetUrls).map(async (assetUrl) => {
        try {
          await cache.add(assetUrl);
        } catch {
          // ignore individual precache failures
        }
      }),
    );
  } catch {
    // ignore precache failures
  }
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  if (pushSuffix) return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE_NAME);
      await Promise.all(
        PRECACHE_URLS.map(async (url) => {
          try {
            await cache.add(url);
          } catch {
            // ignore individual precache failures
          }
        }),
      );
      await precacheBuildAssets(cache);
    })(),
  );
});

self.addEventListener("activate", (event) => {
  if (pushSuffix) return;
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (key.startsWith(CACHE_PREFIX) && key !== STATIC_CACHE_NAME) {
            return caches.delete(key);
          }
          return undefined;
        }),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (pushSuffix) return;
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok && (await isAppShell(response.clone()))) {
            const cache = await caches.open(STATIC_CACHE_NAME);
            // Without room for the copy, the page itself is still good.
            await cache.put(APP_SHELL_URL, response.clone()).catch(() => undefined);
          }
          return response;
        } catch {
          const cache = await caches.open(STATIC_CACHE_NAME);
          const cached = await cache.match(APP_SHELL_URL);
          return cached ?? new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
        }
      })(),
    );
    return;
  }

  if (!isCacheableAsset(url.pathname)) {
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) {
        event.waitUntil(
          (async () => {
            try {
              const response = await fetch(request);
              if (response.ok) {
                await cache.put(request, response.clone());
              }
            } catch {
              // ignore background refresh failures
            }
          })(),
        );
        return cached;
      }

      try {
        const response = await fetch(request);
        if (response.ok) {
          await cache.put(request, response.clone()).catch(() => undefined);
        }
        return response;
      } catch {
        return new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
      }
    })(),
  );
});

// The page and worker share one atomic presentation ledger. It contains only
// account/event IDs and timestamps, never notification bodies or credentials.
function notificationDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("instafy-notifications", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("presentation");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function notificationAccount(accountId, claimEventId) {
  const db = await notificationDatabase();
  return new Promise((resolve) => {
    const tx = db.transaction("presentation", "readwrite");
    const store = tx.objectStore("presentation");
    let accepted = null;
    const account = store.get("active-account" + pushSuffix);
    const owner = store.get("web-push-owner" + pushSuffix);
    owner.onsuccess = () => {
      if (!account.result) { accepted = "signed-out"; return; }
      if (account.result !== accountId || owner.result !== accountId) return;
      accepted = "match";
      if (!claimEventId) return;
      const old = store.openCursor();
      old.onsuccess = () => {
        const cursor = old.result;
        if (!cursor) return;
        if (typeof cursor.value === "number" && cursor.value < Date.now() - 30 * 24 * 60 * 60 * 1000) cursor.delete();
        cursor.continue();
      };
      store.add(Date.now(), `${accountId}:${claimEventId}`);
    };
    tx.oncomplete = () => { db.close(); resolve(accepted); };
    // A duplicate claim aborts the write transaction but does not revoke the
    // account match read within it. Mismatches remain null.
    tx.onabort = () => { db.close(); resolve(accepted); };
    tx.onerror = () => {};
  });
}
const NOTIFICATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function canonicalPushUrl(value) {
  if (typeof value !== "string" || value.length > 512 || !value.startsWith("/") || value.startsWith("//")) return null;
  try {
    const url = new URL(value, self.location.origin);
    if (url.origin !== self.location.origin || url.pathname !== "/studio" || url.hash) return null;
    const keys = [...url.searchParams.keys()];
    const support = url.searchParams.get("supportReportId");
    const project = url.searchParams.get("projectId");
    const conversation = url.searchParams.get("conversationControllerId");
    if (keys.length === 0) return "/studio";
    if (keys.length === 1 && support && NOTIFICATION_UUID.test(support)) return `/studio?supportReportId=${support.toLowerCase()}`;
    if (keys.length === 1 && project && NOTIFICATION_UUID.test(project)) return `/studio?projectId=${project.toLowerCase()}`;
    if (keys.length === 2 && project && conversation && NOTIFICATION_UUID.test(project) && NOTIFICATION_UUID.test(conversation)) return `/studio?projectId=${project.toLowerCase()}&conversationControllerId=${conversation.toLowerCase()}`;
    if (keys.length === 2 && project && NOTIFICATION_UUID.test(project) && url.searchParams.get("panel") === "automations") return `/studio?projectId=${project.toLowerCase()}&panel=automations`;
  } catch { /* Invalid or untrusted URL. */ }
  return null;
}
// Lock-screen text is limited to the controller's static templates. Never
// forward a sender-supplied title or body to a client.
const SAFE_NOTIFICATION_TEMPLATES = new Map([
  ["There is a new reply to your support report.", "Instafy"],
  ["Your support report has been resolved.", "Instafy"],
  ["There is a new reply in your conversation.", "Instafy"],
  ["Open Instafy's browser in this chat to continue.", "Octo paused"],
  ["Continue in Instafy Desktop on the computer where you started.", "Octo paused"],
  ["A run could not finish.", "Instafy"],
  ["Your automation has finished.", "Instafy"],
  ["Your automation could not finish.", "Instafy"],
  ["You’re invited to a live group. Open the chat to join.", "Group invitation"],
  ["Someone joined your live group.", "Group update"],
]);
// Tabs can have different active logins. Probe for the best tab
// without sending the destination. Frozen tabs and older clients may not reply.
async function notificationWindows(accountId) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return Promise.all(windows.filter(client => client.frameType !== "nested")
    .map(client => probeNotificationWindow(client, accountId)));
}
function probeNotificationWindow(client, accountId) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const timeout = setTimeout(() => finish(null), 500);
    function finish(owner) {
      clearTimeout(timeout);
      port1.close();
      resolve({ client, owner });
    }
    port1.onmessage = event => finish(event.data);
    try { client.postMessage({ type: "instafy:notification-owner", accountId }, [port2]); }
    catch { finish(null); }
  });
}

async function openNotificationWindow(accountId) {
  // A new tab restores the last selected login, which may be different.
  // Wait for Studio to install its guard before sending the destination.
  const client = await self.clients.openWindow("/studio");
  if (!client) return;
  const deadline = Date.now() + 10_000;
  do {
    const result = await probeNotificationWindow(client, accountId);
    if (result.owner === "match" || result.owner === "retained" || result.owner === "signed-out") return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
}
self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload;
    try { payload = event.data?.json(); } catch { return; }
    if (!payload || !NOTIFICATION_UUID.test(payload.eventId) || !NOTIFICATION_UUID.test(payload.accountId)) return;
    const url = canonicalPushUrl(payload.url);
    if (!url) return;
    try {
      if (await notificationAccount(payload.accountId) !== "match") return;
      const windows = await notificationWindows(payload.accountId);
      // userVisibleOnly requires displaying every valid push, including retries
      // and focused windows (WebKit can revoke permission for silent pushes).
      // The stable tag replaces an earlier OS notification where supported.
      // matchAll awaited above; a sign-out or account switch may have happened
      // meanwhile. The atomic second account check must gate presentation too.
      if (await notificationAccount(payload.accountId, payload.eventId) !== "match") return;
      broadcastPush(windows, { type: "instafy:notification-received", accountId: payload.accountId, eventId: payload.eventId, url });
      const title = SAFE_NOTIFICATION_TEMPLATES.get(payload.body);
      await self.registration.showNotification(title ?? "Instafy", {
        body: title ? payload.body : "You have a new notification.",
        tag: `${payload.accountId}:${payload.eventId}`,
        renotify: false,
        data: { url, eventId: payload.eventId, accountId: payload.accountId },
      });
      broadcastPush(windows, { type: SW_PUSH_DEBUG_EVENT, phase: "shown", eventId: payload.eventId });
    } catch { /* Fail closed; durable notification remains in the center. */ }
  })());
});
self.addEventListener("notificationclick", (event) => {
  event.notification?.close?.();
  const payload = event.notification?.data;
  const url = canonicalPushUrl(payload?.url);
  if (!url || !NOTIFICATION_UUID.test(payload?.accountId) || !NOTIFICATION_UUID.test(payload?.eventId)) return;
  event.waitUntil((async () => {
    // The IDs-only receipt survives RequireAuth; Studio validates the account
    // again before marking the authorized event read after opening its target.
    const target = new URL(url, self.location.origin);
    target.searchParams.set("notificationEventId", payload.eventId.toLowerCase());
    target.searchParams.set("notificationAccountId", payload.accountId.toLowerCase());
    const destination = `${target.pathname}${target.search}`;
    const allowed = await notificationAccount(payload.accountId);
    if (!allowed) return;
    const windows = await notificationWindows(payload.accountId);
    // Revalidate after the asynchronous window lookup, including signed-out
    // clicks that changed to a different signed-in account during the lookup.
    if (await notificationAccount(payload.accountId) !== allowed) return;
    let tab = windows.find(({ owner }) => owner === allowed);
    if (!tab && allowed === "signed-out") return self.clients.openWindow?.(destination);
    tab ??= windows.find(({ owner }) => owner === "retained");
    if (!tab && self.clients.openWindow) {
      tab = await openNotificationWindow(payload.accountId);
      if (await notificationAccount(payload.accountId) !== allowed) return;
    }
    if (!tab) return;
    if (tab.owner === "signed-out") {
      // The new tab may restore a signed-out login even while the recipient is retained.
      await tab.client.navigate(destination);
    } else {
      tab.client.postMessage({
        type: tab.owner === "retained" ? "instafy:notification-switch" : "instafy:notification-click",
        accountId: payload.accountId, eventId: payload.eventId, url,
      });
    }
    await tab.client.focus();
  })().catch(() => { /* Keep the item unread on lookup or navigation failure. */ }));
});
