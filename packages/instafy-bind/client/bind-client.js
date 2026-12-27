/*!
 * instafy-bind client (served by the binder at __bind/client.js).
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Load it with a script tag whose src is "__bind/client.js" (relative to the page), then:
 *   const { intents } = await instafyBind.ready;
 *   const id = instafyBind.intent("check_product", { url, size, ref }, { ref });
 *   instafyBind.on("records", ({ records }) => render(records));
 *   instafyBind.on("done", (msg) => { if (msg.id === id) ... });
 *
 * Events for on(type, fn): hello, ack, progress, results, done, error, command, records (store changed),
 * intent (local), and "*" (fn(type, payload)). Each also fires as a window CustomEvent "bind:<type>".
 * Transports in: SSE from the binder, postMessage from window.parent (source "instafy-host", only from the origins
 * the binder lists in health.parentOrigins), and polling data/version.json while SSE is down. All are deduped.
 * Record strings are data: render them with textContent.
 *
 * Ask Octo (agent intents): the binder never runs them for a viewer. Framed by a host that takes asks (Studio: layout
 * caps.ask === true), they are in `names` like any intent and intent() hands the click to the host, which sends it as
 * the clicker's own chat message: {source:"instafy-bind", v:1, type:"ask", payload:{id, intent, label, params, ref}}.
 * The payload also carries the intent's `say` (bound.json's chat line) and `confirm: true` when it has them.
 * The host answers {type:"ask-status", payload:{id, state: "confirm"|"sent"|"done"|"declined"|"failed", reason?}}
 * ("confirm": it is asking the person first, so the click waits instead of timing out). When caps.ask
 * is a string, this person may not send messages there: the asks are listed with `disabled: <that reason>` and a click
 * says so. Anywhere else asks are not offered (the page hides them like any intent not in `names`).
 *
 * Location: `await instafyBind.location()` (or location({watch: true}, onPosition)). In a host that offers it (layout
 * caps.location === "host") the host asks the browser once and shows which site got the position; a page of its own
 * asks navigator.geolocation; a framed page with no such host rejects with code "unavailable" ("Location is not
 * available in this preview yet.").
 *
 * Follow mode (Studio's Present / Follow): framed by Studio, the page shares its view while Studio
 * says "present": path, query, hash, the element with an id at the top of the window and the scroll position. A
 * follower's copy applies it (history.replaceState + popstate, then scrolls there). Keep sort and filters in the URL
 * query and give rows ids, and that is all. A page with more state: instafyBind.follow({ get: () => state,
 * apply: (state) => show(state) }). instafyBindConfig.view = false turns it off.
 *
 * Studio's look: its layout message sets <html data-theme="light|dark"> (unless <html data-theme-fixed>) and
 * data-host-title="shown" while Studio shows the page title; the starters' theme.css reads both.
 *
 * First draw: a page that draws its first view after it loads (it fetches its data first, as the starters' site.start
 * does) calls instafyBind.drawsLater() as it starts, and instafyBind.drawn() once that view is drawn (or it shows why
 * it cannot draw). The layout's ack then lists "ready", and "ready" goes to the host once drawn: Studio goes on
 * saying it is opening the site until then, with the page out of sight under that line.
 *
 * The viewer token arrives once as #k=<token>. The client trades it for an HttpOnly cookie (POST __bind/session),
 * removes it from the address bar and never exposes it to other scripts.
 */
(function () {
  "use strict";
  if (window.instafyBind && window.instafyBind.version) return;

  var HOST_TYPES = ["hello", "ack", "progress", "results", "done", "error", "command"];
  var LOW_TRUST_LANES = ["assist", "capture"];
  var NO_LISTENER_MS = 5000;
  var cfg = window.instafyBindConfig || {};
  var script = document.currentScript;
  var base = script && script.src ? script.src.replace(/client\.js(?:[?#].*)?$/, "") : new URL("__bind/", location.href).href;
  var siteRoot = base.replace(/__bind\/$/, "");
  var listeners = {};
  var seen = new Set();
  var seenOrder = [];
  var store = new Map();
  var pending = new Map();
  var active = new Map(); // every viewer's running intents, from acks: id -> {name, ref, status}
  var catalog = null;
  var asks = []; // agent intents: asks the host sends as the clicker's message (catalog entries from the binder)
  var askIds = new Set(); // ids of asks sent to the host, so only its answers about them count
  var hostReady = false;
  var sseOpen = false;
  var parentOrigin = null;
  var parentOrigins = null; // the origins that may host this page in a frame (the binder's list + this origin); null until known
  var parentQueue = [];
  var lastVersion = -1;
  var snapshot;
  var hasToken = false;
  var resolveReady;
  var ready = new Promise(function (resolve) { resolveReady = resolve; });

  // ---- token: #k=<token> in the share URL. Read once, then removed from the address bar.
  function takeToken() {
    var match = /(?:^#|[#&])k=([A-Za-z0-9_-]{16,128})/.exec(location.hash || "");
    if (!match) return "";
    try {
      var rest = location.hash.replace(/^#/, "").split("&").filter(function (part) { return part.indexOf("k=") !== 0; }).join("&");
      history.replaceState(history.state, "", location.pathname + location.search + (rest ? "#" + rest : ""));
    } catch (e) { /* sandboxed frames may refuse */ }
    return match[1];
  }
  var token = takeToken();
  function authHeaders(extra) {
    var headers = extra || {};
    if (token) headers["x-bind-token"] = token;
    return headers;
  }

  // ---- events
  function emit(type, payload) {
    (listeners[type] || []).slice().forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error("[instafy-bind] listener for " + type + " failed", e); }
    });
    (listeners["*"] || []).slice().forEach(function (fn) {
      try { fn(type, payload); } catch (e) { console.error("[instafy-bind] * listener failed", e); }
    });
    try { window.dispatchEvent(new CustomEvent("bind:" + type, { detail: payload })); } catch (e) { /* old browsers */ }
  }
  function on(type, fn) {
    (listeners[type] = listeners[type] || []).push(fn);
    return function off() {
      var list = listeners[type] || [];
      var i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  // ---- records store (instafy.records@1 merge rules, same as the binder)
  function recordKey(r) {
    if (r.type === "claim") return "c:" + r.cid;
    if (r.type === "offer") return "o:" + r.oid;
    if (r.type === "item") return "i:" + r.iid;
    return null;
  }
  function observed(r) { return Date.parse((r && r.prov && r.prov.observed_at) || "") || 0; }
  function laneOf(r) { return (r && r.prov && r.prov.lane) || null; }
  function canReplace(prev, next) {
    if (LOW_TRUST_LANES.indexOf(laneOf(next)) >= 0 && LOW_TRUST_LANES.indexOf(laneOf(prev)) < 0) return false;
    return observed(next) >= observed(prev);
  }
  function mergeRecords(list) {
    var changed = [];
    (list || []).forEach(function (r) {
      if (!r || typeof r !== "object") return;
      var key = recordKey(r);
      if (!key || !r.prov) return;
      var prev = store.get(key);
      if (prev) {
        if (canReplace(prev, r) && JSON.stringify(prev) !== JSON.stringify(r)) { store.set(key, r); changed.push(r); }
        return;
      }
      if (r.type === "claim") {
        var older = null;
        store.forEach(function (x, k) {
          if (!older && x.type === "claim" && x.ref === r.ref && x.attr === r.attr && x.prov && x.prov.source === r.prov.source && laneOf(x) === laneOf(r)) older = k;
        });
        if (older) {
          if (canReplace(store.get(older), r)) { store.delete(older); store.set(key, r); changed.push(r); }
          return;
        }
      }
      store.set(key, r);
      changed.push(r);
    });
    return changed;
  }
  function allRecords(ref) {
    var out = [];
    store.forEach(function (r) { if (!ref || r.ref === ref) out.push(r); });
    return out;
  }
  function ingestRecords(list, source) {
    var changed = mergeRecords(list);
    if (changed.length) emit("records", { records: allRecords(), changed: changed, source: source });
    return changed;
  }

  // ---- host messages
  function dedupeKey(m) {
    switch (m.type) {
      case "hello": return null;
      case "ack": return "ack|" + m.id + "|" + m.status;
      case "done": case "error": return m.type + "|" + m.id;
      case "progress": return "progress|" + m.id + "|" + (m.at || "") + "|" + JSON.stringify(m.progress || {});
      case "results": return "results|" + m.id + "|" + (m.at || "") + "|" + JSON.stringify(m.files || {}) + "|" + ((m.records || []).length);
      case "command": return "command|" + (m.at || "") + "|" + JSON.stringify(m.command || {});
      default: return null;
    }
  }
  function remember(key) {
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    seenOrder.push(key);
    if (seenOrder.length > 2000) seen.delete(seenOrder.shift());
    return true;
  }
  // Older binders report a coalesced job under its first intent id; re-address it to this page's own id.
  function localize(m) {
    if (!m.id || pending.has(m.id) || !Array.isArray(m.ids)) return m;
    for (var i = 0; i < m.ids.length; i++) {
      if (pending.has(m.ids[i])) { var copy = Object.assign({}, m); copy.id = m.ids[i]; return copy; }
    }
    return m;
  }
  // Built-in toast (Instafy look: charcoal, works on light and dark pages). Placement sits on the
  // .instafy-bind-toast class so a host page's element rules (div { position: relative; padding: 0 })
  // cannot break it; the look sits in :where() and reads --bind-toast-* custom properties, so a site
  // re-skins it with those properties or with any .instafy-bind-toast rule of its own.
  var TOAST_CSS = ".instafy-bind-toast{position:fixed;inset:auto auto max(24px,env(safe-area-inset-bottom)) 50%;" +
    "transform:translateX(-50%);box-sizing:border-box;width:max-content;height:auto;max-width:min(calc(100vw - 32px),480px);" +
    "margin:0;padding:var(--bind-toast-padding,10px 18px);z-index:2147483647;pointer-events:none}" +
    ":where(.instafy-bind-toast){border-radius:var(--bind-toast-radius,16px);background:var(--bind-toast-bg,var(--if-toast-bg,#262626));" +
    "color:var(--bind-toast-ink,var(--if-toast-fg,#fafafa));border:1px solid var(--bind-toast-border,rgb(255 255 255/.08));" +
    "box-shadow:0 12px 32px -12px rgb(0 0 0/.45);" +
    "font:500 14px/1.4 var(--bind-toast-font,var(--if-font,Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif))}";
  var toastEl = null, toastTimer = null;
  function showToast(text) {
    if (!document.getElementById("instafy-bind-style")) {
      var style = document.createElement("style");
      style.id = "instafy-bind-style";
      style.textContent = TOAST_CSS;
      document.head.appendChild(style);
    }
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "instafy-bind-toast";
      toastEl.setAttribute("role", "status");
    }
    toastEl.textContent = String(text || "").slice(0, 200);
    document.body.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.remove(); }, 4000);
  }
  function handleHost(raw, via) {
    if (!raw || raw.source !== "instafy-host" || raw.v !== 2 || HOST_TYPES.indexOf(raw.type) < 0) return;
    var m = localize(raw);
    if (!remember(dedupeKey(m))) return;
    var ids = m.id ? [m.id] : [];
    var myIntent = null;
    ids.forEach(function (id) { if (pending.has(id)) myIntent = pending.get(id); });
    if (m.type === "hello") {
      if (m.capabilities && Array.isArray(m.capabilities.intents) && !catalog) {
        catalog = m.capabilities.intents.map(function (name) { return { name: name }; });
        finishReady({ connected: true, via: via });
      }
    } else if (m.type === "ack") {
      ids.forEach(function (id) {
        var p = pending.get(id);
        if (m.status === "rejected") { pending.delete(id); active.delete(id); return; }
        if (p) { p.status = m.status; p.job = m.job || p.job; if (p.timer) { clearTimeout(p.timer); p.timer = null; } }
        if (m.name) active.set(id, { id: id, name: m.name, ref: m.ref || (p && p.ref) || null, status: m.status, mine: !!p });
      });
    } else if (m.type === "progress") {
      ids.forEach(function (id) {
        var p = pending.get(id);
        if (p) { p.status = "running"; p.progress = m.progress; }
        var a = active.get(id);
        if (a) { a.status = "running"; a.progress = m.progress; }
      });
    } else if (m.type === "results") {
      ingestRecords(m.records, via);
    } else if (m.type === "done" || m.type === "error") {
      ids.forEach(function (id) { pending.delete(id); active.delete(id); });
    }
    // Only this page knows which actions it sent. Use its local reference
    // even for rejections and poll replies that carry nothing but the id.
    if (m.id) m = { ...m, mine: !!myIntent, name: m.name || myIntent?.name, ref: myIntent?.ref || m.ref };
    if (myIntent && myIntent.onStatus) {
      try { myIntent.onStatus(m); } catch (e) { console.error("[instafy-bind] status callback failed", e); }
    }
    emit(m.type, m);
    if (ids.length && (m.type === "ack" || m.type === "progress" || m.type === "done" || m.type === "error")) emitPending();
    // A failed click must never look like nothing happened: when the page shows no errors itself, say so.
    if (m.type === "error" && myIntent && !myIntent.onStatus && cfg.builtins !== false && !(m.error && m.error.code === "cancelled") &&
        !(listeners.error && listeners.error.length) && !(listeners["*"] && listeners["*"].length)) {
      var why = (m.error && m.error.message) || m.message || "it failed";
      showToast(String(myIntent.name).replace(/_/g, " ") + " did not work: " + String(why).slice(0, 140));
    }
    if (m.type === "command" && cfg.builtins !== false && m.command) {
      if (m.command.name === "toast") showToast(m.command.args && m.command.args.text);
      if (m.command.name === "reload") setTimeout(function () { location.reload(); }, 50);
    }
  }
  // Anything a page draws from isPending (a "Checking…" button) must redraw when this fires: on send, ack,
  // progress, done, error, a local reject and cancel. `records` alone fires before `done` clears the click.
  function pendingList() {
    var list = [];
    var add = function (x) { if (!list.some(function (y) { return y.id === x.id; })) list.push({ id: x.id, name: x.name, ref: x.ref || null, status: x.status || null }); };
    pending.forEach(add);
    active.forEach(add);
    return list;
  }
  function emitPending() { emit("pending", { pending: pendingList() }); }
  function localAck(id, status, reason, extra) {
    handleHost(Object.assign({ source: "instafy-host", v: 2, type: "ack", id: id, status: status, reason: reason }, extra || {}), "local");
  }

  // ---- intents out
  /** n uniform base36 characters (bytes 252-255 are dropped, so no character is likelier than another) */
  function rand36(n) {
    var out = "";
    while (out.length < n) {
      var bytes = new Uint8Array(n * 2);
      (window.crypto || {}).getRandomValues ? crypto.getRandomValues(bytes) : bytes.forEach(function (_, i) { bytes[i] = Math.random() * 256; });
      bytes.forEach(function (b) { if (b < 252 && out.length < n) out += (b % 36).toString(36); });
    }
    return out;
  }
  function newId() {
    return "int_" + Date.now().toString(36) + "_" + rand36(4);
  }
  function post(msg) {
    return fetch(base + "intent", { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(msg), credentials: "same-origin" })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (msg.name === "cancel") return;
          // An agent intent the binder will not run for this viewer: it is an ask, which only the host can send.
          if (res.status === 409 && body.reason === "ask_via_host") return askHost(msg);
          if (res.status === 202 || res.status === 409) {
            var p = pending.get(msg.id);
            if (p && body.cancel_key) p.cancelKey = body.cancel_key;
            handleHost({ source: "instafy-host", v: 2, type: "ack", id: msg.id, job: body.job, status: body.status || "queued" }, "http");
            if (p && p.cancelRequested && pending.has(msg.id)) cancel(msg.id);
          } else {
            var reason = body.reason || (res.status === 401 ? "token" : res.status === 429 ? "cooldown" : "http " + res.status);
            localAck(msg.id, "rejected", String(reason).slice(0, 140), { retry_after_s: body.retry_after_s });
          }
        });
      })
      .catch(function () { localAck(msg.id, "rejected", "offline"); });
  }
  function toParent(msg) {
    // Only to a parent that said hello from an allowed origin; never to "*".
    if (window.parent === window || !parentOrigin) return false;
    try { window.parent.postMessage(msg, parentOrigin); return true; } catch (e) { return false; }
  }
  // ---- Ask Octo through the host (see the header)
  var ASK_ELSEWHERE = "Ask Octo works when this page is open in Instafy.";
  var ASK_NO_ANSWER = "Instafy did not answer. Try again, or ask in the chat.";
  /** true: the host sends asks as the clicker's message; a string: it does not let this person send (why); else null. */
  function askState() {
    var a = hostLayout && embedded() ? hostLayout.caps.ask : null;
    return a === true || typeof a === "string" ? a : null;
  }
  /** An agent intent: one of the asks, or one the binder listed as its own (the owner's local --agent-executor). */
  function askDef(name) {
    var list = asks.concat((catalog || []).filter(function (d) { return d.executor === "agent"; }));
    for (var i = 0; i < list.length; i += 1) if (list[i].name === name) return list[i];
    return null;
  }
  /** Asks are in the catalog only while a host takes them (or says why this person cannot). */
  function syncAsks() {
    if (!catalog) return;
    var state = askState();
    catalog = catalog.filter(function (d) { return d.via !== "host"; });
    if (state === null) return;
    asks.forEach(function (d) {
      catalog.push(Object.assign({}, d, { via: "host" }, typeof state === "string" ? { disabled: state } : {}));
    });
  }
  // An ask becomes a chat message everyone in the conversation reads, so the viewer's position goes rounded to about
  // 100 m (3 decimals) without accuracy, altitude, heading or speed, and params the intent lists in private_params
  // stay out. The same rules as the binder's (src/apply.mjs shareableParams, src/executors/agent.mjs coarsen).
  var LOCATION_PARAM_RE = /^(lat|lng|lon|long|latitude|longitude|coords?|coordinates|position|geo|geolocation|location|accuracy|altitude|heading|near|near_me|my_location|user_location)$/i;
  var POSITION_DETAIL_RE = /^(accuracy|altitude|heading|speed)$/i;
  var COORD_PAIR_RE = /^\s*-?\d{1,3}\.\d+\s*,\s*-?\d{1,3}\.\d+\s*$/;
  function looksLikePosition(v) {
    if (typeof v === "string") return COORD_PAIR_RE.test(v);
    if (!v || typeof v !== "object") return false;
    if (Array.isArray(v)) return v.length >= 2 && v.length <= 3 && v.every(function (n) { return typeof n === "number"; }) && Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 180 && v.some(function (n) { return !Number.isInteger(n); });
    return Object.keys(v).some(function (k) { return LOCATION_PARAM_RE.test(k); });
  }
  function coarse(n) { return Math.round(n * 1000) / 1000; }
  function coarsen(v) {
    if (typeof v === "number") return Number.isInteger(v) ? v : coarse(v);
    if (typeof v === "string") return v.replace(/-?\d{1,3}\.\d+/g, function (m) { return String(coarse(Number(m))); });
    if (Array.isArray(v)) return v.map(coarsen);
    if (v && typeof v === "object") {
      var out = {};
      Object.keys(v).forEach(function (k) { if (!POSITION_DETAIL_RE.test(k)) out[k] = coarsen(v[k]); });
      return out;
    }
    return v;
  }
  /** {params, withheld, coarsened}: what an ask may carry into the chat. */
  function askParams(params, def) {
    var declared = Array.isArray(def.private_params) ? def.private_params : [];
    var out = {}, withheld = [], coarsened = [];
    Object.keys(params && typeof params === "object" ? params : {}).forEach(function (k) {
      var v = params[k];
      if (declared.indexOf(k) >= 0 || POSITION_DETAIL_RE.test(k)) { withheld.push(k); return; }
      if (LOCATION_PARAM_RE.test(k) || looksLikePosition(v)) { out[k] = coarsen(v); coarsened.push(k); return; }
      out[k] = v;
    });
    return { params: out, withheld: withheld, coarsened: coarsened };
  }
  function askHost(msg) {
    var def = askDef(msg.name);
    var state = askState();
    if (!def || state === null) return localAck(msg.id, "rejected", ASK_ELSEWHERE);
    if (typeof state === "string") return localAck(msg.id, "rejected", state);
    var shared = askParams(msg.params, def);
    var payload = { id: msg.id, intent: msg.name, label: String(def.label || msg.name).slice(0, 120), params: shared.params, ref: msg.ref };
    // bound.json's own words for the chat line ("Check size {size}") and whether the host confirms first
    if (typeof def.say === "string" && def.say) payload.say = def.say.slice(0, 120);
    if (def.confirm === true) payload.confirm = true;
    if (shared.withheld.length) payload.withheld = shared.withheld;
    if (shared.coarsened.length) payload.coarsened = shared.coarsened;
    askIds.add(msg.id);
    if (!toHost("ask", payload)) { askIds.delete(msg.id); return localAck(msg.id, "rejected", ASK_ELSEWHERE); }
    var p = pending.get(msg.id);
    if (p) p.timer = setTimeout(function () { if (pending.has(msg.id) && pending.get(msg.id).status === "sending") { askIds.delete(msg.id); localAck(msg.id, "rejected", ASK_NO_ANSWER); } }, NO_LISTENER_MS);
  }
  function onAskStatus(p) {
    var id = typeof p.id === "string" ? p.id : null;
    if (!id || !askIds.has(id)) return;
    var reason = typeof p.reason === "string" && p.reason ? p.reason.slice(0, 140) : null;
    var base2 = { source: "instafy-host", v: 2, id: id, name: (pending.get(id) || {}).name };
    if (p.state === "sent") handleHost(Object.assign({ type: "ack", status: "sent" }, base2), "host");
    // the host shows its own confirm first (the intent says confirm: true): the click waits for the person there
    else if (p.state === "confirm") handleHost(Object.assign({ type: "ack", status: "needs_confirm" }, base2), "host");
    // the ask's run ended: Octo answers through the site's records files, so fetch them fresh for this page
    else if (p.state === "done") { askIds.delete(id); handleHost(Object.assign({ type: "done", summary: reason }, base2), "host"); if (hostReady) loadRecords(); }
    else if (p.state === "declined") { askIds.delete(id); localAck(id, "rejected", reason || "Not sent."); }
    else if (p.state === "failed") { askIds.delete(id); handleHost(Object.assign({ type: "error", error: { code: "ask_failed", message: reason || "Octo could not answer." } }, base2), "host"); }
  }

  function intent(name, params, opts) {
    opts = opts || {};
    if (catalog && name !== "cancel" && !catalog.some(function (i) { return i.name === name; })) {
      throw new Error("instafy-bind: intent \"" + name + "\" is not available on this site");
    }
    var isAsk = name !== "cancel" && asks.some(function (d) { return d.name === name; }) &&
      !(catalog || []).some(function (i) { return i.name === name && i.via !== "host"; });
    var msg = {
      source: "instafy-site", v: 2, type: "intent", id: newId(), name: name, params: params || {},
      ui: opts.ui == null ? null : String(opts.ui), ref: opts.ref == null ? null : String(opts.ref),
      site: { title: String(document.title || "").slice(0, 120), path: location.pathname.slice(0, 300) },
      at: new Date().toISOString()
    };
    if (opts.attr) msg.attr = String(opts.attr);
    if (opts.state && typeof opts.state === "object") msg.state = opts.state;
    if (name !== "cancel") pending.set(msg.id, { id: msg.id, name: name, params: msg.params, ref: msg.ref || (params && typeof params.ref === "string" ? params.ref : null), status: "sending", at: msg.at, onStatus: opts.onStatus });
    emit("intent", msg);
    if (name !== "cancel") emitPending();
    // An ask never goes to the binder or to a v2 parent: only the host that takes asks may send it, as the clicker.
    if (isAsk) { askHost(msg); return msg.id; }
    var sentToParent = toParent(msg);
    ready.then(function () {
      if (hostReady) post(msg);
      else if (sentToParent && name !== "cancel") {
        // Embedded without a binder: the parent must answer, or the click is cleared (spec: 5 s).
        var p = pending.get(msg.id);
        if (p) p.timer = setTimeout(function () { if (pending.has(msg.id) && pending.get(msg.id).status === "sending") localAck(msg.id, "rejected", "No host answered this page."); }, NO_LISTENER_MS);
      } else if (name !== "cancel") {
        localAck(msg.id, "rejected", "No binder is connected to this page. Run instafy-bind serve.");
      }
    });
    return msg.id;
  }
  function cancel(id) {
    var p = pending.get(id);
    // Cancelled before the binder answered: send the cancel once the cancel key arrives.
    if (p && !p.cancelKey && p.status === "sending" && hostReady) { p.cancelRequested = true; return null; }
    return intent("cancel", { id: id, key: (p && p.cancelKey) || "" });
  }

  // ---- helpers pages keep re-writing
  function isPending(ref, name) {
    var hit = false;
    var match = function (x) { if ((!ref || x.ref === ref) && (!name || x.name === name)) hit = true; };
    pending.forEach(match);
    active.forEach(match);
    return hit;
  }
  function ageSeconds(record) { var at = observed(record); return at ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null; }
  function ageText(record) {
    var s = ageSeconds(record);
    if (s == null) return "";
    if (s < 60) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  }
  function expired(record) {
    var ttl = record && record.prov && record.prov.ttl_s;
    return typeof ttl === "number" && ttl > 0 && observed(record) + ttl * 1000 < Date.now();
  }
  /**
   * Run the intent that produced a record again, with the same params (prov.intent). Returns the new id, or null
   * when there is nothing to re-send or the binder withheld params (a viewer's position): ask for them again.
   */
  function retry(record, opts) {
    var src = record && record.prov && record.prov.intent;
    if (!src || !src.name) return null;
    if (Array.isArray(src.withheld) && src.withheld.length) return null;
    var params = Object.assign({}, src.params || {});
    return intent(src.name, params, Object.assign({ ref: typeof params.ref === "string" ? params.ref : record.ref || null }, opts || {}));
  }

  // ---- connection
  function finishReady(extra) {
    var list = (catalog || []).slice();
    var byName = Object.create(null);
    list.forEach(function (def) {
      byName[def.name] = def;
      // Preserve Array methods and length for valid names such as "map".
      if (!(def.name in list)) Object.defineProperty(list, def.name, { value: def, configurable: true });
    });
    resolveReady(Object.assign({ intents: list, byName: byName, names: list.map(function (d) { return d.name; }) }, extra));
  }
  function getJson(url) {
    return fetch(url, { cache: "no-store", headers: authHeaders(), credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; });
  }
  function loadRecords({ ifNeeded = false } = {}) {
    if (!hostReady) return Promise.resolve(false);
    // Initial readers share the in-flight or successful snapshot. A refresh
    // after a completed action must see its writes, even during startup.
    if (ifNeeded && snapshot) return snapshot;
    const read = getJson(base + "records").then(function (body) {
      if (!Array.isArray(body?.records)) return false;
      ingestRecords(body.records, "load");
      if (snapshot === read) lastVersion = typeof body.v === "number" ? body.v : 0;
      return true;
    }).catch(() => false);
    snapshot = read;
    read.then(ok => { if (!ok && snapshot === read) snapshot = null; });
    return read;
  }
  function loadStaticRecords() {
    // No binder (a static snapshot): load the records files bound.json and version.json name.
    var files = {};
    return Promise.all([
      getJson(siteRoot + "bound.json").catch(function () { return null; }),
      getJson(siteRoot + "data/version.json").catch(function () { return null; })
    ]).then(function (both) {
      var bound = both[0], version = both[1];
      if (bound && Array.isArray(bound.parentOrigins)) setParentOrigins(bound.parentOrigins);
      if (bound && bound.results && Array.isArray(bound.results.files)) bound.results.files.forEach(function (f) { files[f] = 1; });
      if (bound && bound.intents) Object.keys(bound.intents).forEach(function (n) { var t = bound.intents[n].target; files[(t && t.records) || "data/records/" + n + ".json"] = 1; });
      if (version && version.files) Object.keys(version.files).forEach(function (f) { files[f] = 1; });
      return Promise.all(Object.keys(files).filter(function (f) { return /^data\/records\/[A-Za-z0-9_.-]+\.json$/.test(f); }).map(function (f) {
        return getJson(siteRoot + f).then(function (body) {
          if (body && body.schema === "instafy.records@1") ingestRecords(body.records, "static");
        }).catch(function () {});
      }));
    });
  }
  function openEvents(queryToken, lastEventId) {
    if (typeof EventSource !== "function") return;
    // Actions can finish before the first stream connects. Resume from
    // health on that first request. The browser's Last-Event-ID wins later.
    const url = new URL(base + "events");
    if (Number.isSafeInteger(lastEventId)) url.searchParams.set("lastEventId", lastEventId);
    // The session cookie authenticates the stream; ?k= only when the browser refused the cookie.
    if (queryToken) url.searchParams.set("k", queryToken);
    var es = new EventSource(url.href, { withCredentials: false });
    HOST_TYPES.forEach(function (type) {
      es.addEventListener(type, function (e) {
        try { handleHost(JSON.parse(e.data), "sse"); } catch (err) { /* malformed frame */ }
      });
    });
    es.onopen = function () { sseOpen = true; };
    es.onerror = function () { sseOpen = false; };
    api._events = es;
  }
  function startSession() {
    if (!token) return Promise.resolve(false);
    return fetch(base + "session", { method: "POST", headers: authHeaders(), credentials: "same-origin" })
      .then(function (r) { return r.ok; })
      .catch(function () { return false; });
  }
  function poll() {
    var delay = pending.size ? 3000 : 30000;
    setTimeout(function () {
      if (document.hidden || !hostReady) return poll();
      if (sseOpen) {
        if (!snapshot && hasToken) loadRecords();
        return poll();
      }
      getJson(siteRoot + "data/version.json").then(function (v) {
        if (!v) return;
        if (v.jobs) Object.keys(v.jobs).forEach(function (id) {
          if (pending.has(id) && (v.jobs[id] === "done" || v.jobs[id] === "error")) {
            handleHost({ source: "instafy-host", v: 2, type: v.jobs[id], id: id, error: v.jobs[id] === "error" ? { code: "upstream", message: "See the binder log" } : undefined }, "poll");
          }
        });
        if (typeof v.v === "number" && v.v > lastVersion) return loadRecords();
      }).catch(function () {}).then(poll);
    }, delay);
  }

  // ---- parent frame: only the origins the binder lists (bound.json parentOrigins, and in a preview the Studio that
  // opened it), else this page's own origin. Nobody else, however it frames the page, is its host.
  function setParentOrigins(list) {
    if (parentOrigins) return;
    parentOrigins = (Array.isArray(list) ? list : []).filter(function (o) { return typeof o === "string" && /^https?:\/\/[^\s\/]+$/.test(o); });
    if (parentOrigins.indexOf(location.origin) < 0) parentOrigins.push(location.origin);
    var queued = parentQueue;
    parentQueue = [];
    queued.forEach(onParentMessage);
  }
  function onParentMessage(e) {
    if (!parentOrigins) { if (parentQueue.length < 50) parentQueue.push(e); return; }
    if (e.data.v === 1) return onHostV1(e);
    if (parentOrigins.indexOf(e.origin) < 0) return;
    var data = e.data;
    if (data.type === "hello") parentOrigin = e.origin;
    handleHost(data, "parent");
  }
  window.addEventListener("message", function (e) {
    if (window.parent === window || e.source !== window.parent) return;
    var data = e.data;
    if (!data || data.source !== "instafy-host") return;
    onParentMessage(e);
  });

  var LAYOUT_WAIT_MS = 2000; // framed with ?instafy_host=: how long location() waits for the host's first layout
  var hostQuery = /[?&]instafy_host=[a-z]/.test(location.search || "");
  var hostLayout = null; // the last layout from the host frame (v1), {caps, insets, chrome, title, theme}
  var hostOrigin = null; // the origin that sent the first layout keeps the frame
  var layoutWaiters = [];
  function embedded() { try { return window.parent !== window; } catch (e) { return true; } }
  function hostV1OriginOk(origin) {
    if (!origin || origin === "null" || !parentOrigins) return false;
    if (hostOrigin) return origin === hostOrigin;
    if (parentOrigins.indexOf(origin) < 0) return false;
    // where the browser names the frame's parent (ancestorOrigins), it must be the sender too
    var anc = location.ancestorOrigins;
    return !(anc && anc.length && anc[0] && anc[0] !== "null" && anc[0] !== origin);
  }
  function num(v, min, max) { return typeof v === "number" && isFinite(v) && v >= min && v <= max ? v : null; }
  function onHostV1(e) {
    var d = e.data;
    if (!hostV1OriginOk(e.origin)) return;
    if (d.type === "layout") {
      var previousAsk = askState();
      hostOrigin = e.origin;
      var caps = d.caps && typeof d.caps === "object" ? d.caps : {};
      hostLayout = {
        caps: {
          geolocation: caps.geolocation === true, location: caps.location === "host" ? "host" : null,
          ask: caps.ask === true ? true : typeof caps.ask === "string" && caps.ask.trim() ? caps.ask.trim().slice(0, 140) : null
        },
        insets: d.insets && typeof d.insets === "object" ? d.insets : null,
        chrome: d.chrome === "host" ? "host" : null,
        title: d.title === "shown" || d.title === "hidden" ? d.title : null,
        theme: d.theme === "light" || d.theme === "dark" ? d.theme : null
      };
      applyHostLook(hostLayout);
      syncAsks();
      if (previousAsk !== askState() && document.querySelectorAll) {
        for (const form of document.querySelectorAll(selector)) mounted.get(form)?.();
      }
      var waiting = layoutWaiters;
      layoutWaiters = [];
      waiting.forEach(function (fn) { fn(); });
      emit("layout", hostLayout);
      // follow mode: tell the host this page can share and apply its view, and that it draws its first view after it
      // loads. No "insets": Studio keeps padding the frame.
      var supports = (viewOn ? ["view", "tap"] : []).concat(firstDraw.later ? ["ready"] : []);
      if (supports.length) toHost("layout-ack", { v: 1, supports: supports });
      // drawn before the host's layout came: said now
      tellDrawn();
      return;
    }
    if (d.type === "present" || d.type === "apply-view" || d.type === "apply-tap") return onFollow(d);
    if (d.type === "ask-status") return onAskStatus(d.payload && typeof d.payload === "object" ? d.payload : {});
    gps?.receive(d);
  }
  // Studio's look on <html>: data-theme="light|dark" (theme.css reads it; a page with data-theme-fixed keeps its own)
  // and data-host-title="shown" while Studio's bar shows the page title (theme.css then hides the page's own h1).
  function applyHostLook(l) {
    var root = document.documentElement;
    if (!root || typeof root.setAttribute !== "function") return;
    if (l.theme && !root.hasAttribute("data-theme-fixed")) root.setAttribute("data-theme", l.theme);
    if (l.title === "shown") root.setAttribute("data-host-title", "shown");
    else if (l.title === "hidden") root.removeAttribute("data-host-title");
  }
  function toHost(type, payload) {
    if (!hostOrigin || !embedded()) return false;
    try { window.parent.postMessage({ source: "instafy-bind", v: 1, type: type, payload: payload }, hostOrigin); return true; } catch (e) { return false; }
  }
  // the page's first view: it draws after it loads (drawsLater), it has drawn (drawn), the host was told (told)
  var firstDraw = { later: false, drawn: false, told: false };
  function tellDrawn() {
    if (firstDraw.later && firstDraw.drawn && !firstDraw.told && toHost("ready", {})) firstDraw.told = true;
  }
  /**
   * "host" when the frame's host answers location requests; "browser" on a page of its own, or in a frame whose host
   * says the frame may ask the browser (caps.geolocation); else "framed" (no host offers it here). Waits briefly for a
   * host's first layout.
   */
  function locationRoute() {
    function decide() {
      if (!embedded()) return "browser";
      if (hostLayout && hostLayout.caps.location === "host") return "host";
      return hostLayout && hostLayout.caps.geolocation ? "browser" : "framed";
    }
    if (hostLayout || !embedded() || !hostQuery) return Promise.resolve(decide());
    return new Promise(function (resolve) {
      var done = function () { clearTimeout(timer); resolve(decide()); };
      var timer = setTimeout(function () {
        var i = layoutWaiters.indexOf(done);
        if (i >= 0) layoutWaiters.splice(i, 1);
        resolve(decide());
      }, LAYOUT_WAIT_MS);
      layoutWaiters.push(done);
    });
  }
  var viewOn = cfg.view !== false;
  var custom = { get: null, apply: null, auto: true, locationFree: false };
  // the position location() handed this page: kept out of views unless the presenter shares it, for as long as this
  // page lives (it may still hold it in its URL or state), not for a fixed time
  var lastFix = null;
  let gps, presentation, loadingGPS, loadingView;
  let generation = 0;
  window.addEventListener("pagehide", () => {
    generation++;
    if (presentation?.presenting) presentation.onFollow({ type: "present", on: false });
  });

  function locate(options, onPosition, onError) {
    if (gps) return gps.locate(options, onPosition, onError);
    const epoch = generation;
    loadingGPS ??= import(base + "location.mjs").then(({ createLocation }) =>
      gps = createLocation({ locationRoute, rand36, num, remember: fix => { lastFix = fix; }, toHost })
    ).catch(() => {
      loadingGPS = null;
      throw Object.assign(new Error("Location could not load."), { name: "LocationError", code: "unavailable" });
    });
    const start = () => {
      if (epoch !== generation) throw Object.assign(new Error("Location stopped."), { name: "LocationError", code: "stopped" });
      return gps.locate(options, onPosition, onError);
    };
    if (!options?.watch) return loadingGPS.then(start);
    // Keep the synchronous stop handle even if the script is still in flight.
    let watch, stopped = false, failure;
    const loaded = loadingGPS.then(() => {
      if (!stopped) watch = start();
    }).catch(error => {
      if (stopped) return;
      failure = error;
      (options.onError || onError)?.(error);
    });
    return {
      get via() { return watch?.via ?? null; },
      get active() { return watch ? watch.active : !stopped && !failure; },
      stop() { stopped = true; watch?.stop(); },
      async next() {
        await loaded;
        if (failure) { const error = failure; failure = null; stopped = true; throw error; }
        return watch ? watch.next() : { done: true };
      },
      async return() { this.stop(); return { done: true }; },
      [Symbol.asyncIterator]() { return this; }
    };
  }

  // While the module loads, keep only the latest requested view and tap.
  // Stop invalidates a pending start before it can expose a single view.
  const queued = new Map();
  function onFollow(message) {
    if (!viewOn || !hostOrigin) return;
    if (presentation) return presentation.onFollow(message);
    if (message.type === "present") {
      queued.clear();
      if (message.on !== true) return;
    }
    queued.set(message.type, { message, epoch: generation });
    if (loadingView) return;
    loadingView = import(base + "presentation.mjs").then(({ createPresentation }) => {
      presentation = createPresentation({
        custom, emit, num, lastFix: () => lastFix,
        sendFollow(msg) {
          if (!hostOrigin || !embedded() || document.hidden) return false;
          try { window.parent.postMessage(msg, hostOrigin); return true; } catch { return false; }
        }
      });
      for (const { message, epoch } of queued.values()) {
        if (generation === epoch && !document.hidden) presentation.onFollow(message);
      }
      queued.clear();
    }).catch(() => {
      queued.clear();
      loadingView = null;
      showToast("Presentation could not load. Try again.");
    });
  }
  function viewChanged() { presentation?.viewChanged(); }
  /**
   * Share more than the address and scroll position: get() returns this page's own view state (JSON, small), apply(state,
   * {from, smooth}) shows a presenter's. {auto: false} leaves out the address and scroll. Returns {changed(), stop()}.
   */
  function follow(o) {
    o = o || {};
    custom.get = typeof o.get === "function" ? o.get : null;
    custom.apply = typeof o.apply === "function" ? o.apply : null;
    custom.auto = o.auto !== false;
    custom.locationFree = o.locationFree === true;
    viewChanged();
    return { changed: viewChanged, stop: function () { custom.get = null; custom.apply = null; custom.auto = true; custom.locationFree = false; } };
  }

  // Only sites with action forms load the HTML adapter. A site adding
  // controls later can call forms(root) again without wiring a form twice.
  const selector = "form[data-instafy-action]";
  const mounted = new WeakMap();
  let formAttempt = 0;
  async function forms(root = document) {
    const found = root.matches?.(selector) ? [root] : [...root.querySelectorAll(selector)];
    const pending = found.filter(form => !mounted.has(form));
    if (!pending.length) return;
    const enabled = pending.filter(form => !form.inert);
    for (const form of enabled) form.inert = true;
    try {
      // Browsers remember a failed module URL. Give an explicit retry a fresh URL.
      const attempt = formAttempt;
      const module = import(base + "forms.mjs" + (attempt ? "?retry=" + attempt : ""))
        .catch(error => { formAttempt = attempt + 1; throw error; });
      const [{ mount }] = await Promise.all([module, ready]);
      for (const form of pending) {
        if (mounted.has(form)) continue;
        form.querySelector("[data-instafy-load-error]")?.remove();
        mounted.set(form, mount(form, api, (name = form.dataset.instafyAction) => catalog?.find(def => def.name === name)));
      }
    } finally {
      for (const form of enabled) form.inert = false;
    }
  }

  var api = {
    version: "0.3.0",
    ready: ready,
    base: base,
    intent: intent,
    forms: forms,
    cancel: cancel,
    on: on,
    records: function (ref) { return allRecords(ref); },
    refresh: loadRecords,
    pending: function () { return Array.from(pending.keys()); },
    pendingInfo: function (id) { var p = pending.get(id) || active.get(id); return p ? Object.assign({}, p, { cancelKey: undefined, timer: undefined, onStatus: undefined }) : null; },
    /** Running intents of every viewer: [{id, name, ref, status, mine}]. */
    active: function () { return Array.from(active.values()).map(function (a) { return Object.assign({}, a); }); },
    isPending: isPending,
    age: ageSeconds,
    ageText: ageText,
    expired: expired,
    retry: retry,
    /** The binder's job list (debug view). */
    jobs: function () { return getJson(base + "jobs").then(function (b) { return (b && b.jobs) || []; }); },
    ingest: function (msg) { handleHost(msg, "api"); },
    /** The viewer's position, through the host frame when it offers that (Studio), else navigator.geolocation. */
    location: locate,
    /** This page draws its first view after it loads: call drawn() once it has. */
    drawsLater: function () { firstDraw.later = true; },
    /** The page's first view is drawn, or it shows why it cannot draw: a host waiting for it is told once. */
    drawn: function () { firstDraw.later = true; firstDraw.drawn = true; tellDrawn(); },
    /** The host frame's last layout ({caps, insets, chrome, title, theme}), or null when no host sent one. */
    get hostLayout() { return hostLayout ? JSON.parse(JSON.stringify(hostLayout)) : null; },
    /** The intents this binder runs, like `(await ready).names`; [] until the binder answers. Pages often read it directly. */
    get names() { return (catalog || []).map(function (d) { return d.name; }); },
    get connected() { return hostReady; },
    get hasToken() { return hasToken; },
    /** Follow mode: instafyBind.follow({get, apply, auto?}) for a page's own view state (see the header). */
    follow: follow,
    /** The same as parts: view.share(get), view.onApply(apply), view.changed() (send now), presenting / following. */
    view: {
      share: function (fn) { custom.get = typeof fn === "function" ? fn : null; viewChanged(); },
      onApply: function (fn) { custom.apply = typeof fn === "function" ? fn : null; },
      changed: function () { viewChanged(); },
      get presenting() { return !!presentation?.presenting; },
      get following() { return !!presentation?.following; }
    }
  };
  window.instafyBind = api;
  if (document.querySelectorAll && document.addEventListener) {
    // Never let an early submit put fields in the URL while the binder loads.
    document.addEventListener("submit", event => {
      if (event.target.matches?.(selector)) event.preventDefault();
    }, true);
    const setup = () => forms().catch(() => {
      for (const form of document.querySelectorAll(selector)) {
        if (mounted.has(form)) continue;
        const status = document.createElement("output");
        status.setAttribute("data-instafy-load-error", "");
        status.setAttribute("role", "alert");
        status.textContent = "Could not load this form. Reload to try again.";
        form.append(status);
      }
    });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup, { once: true });
    else setup();
  }

  fetch(base + "health", { cache: "no-store", headers: authHeaders(), credentials: "same-origin" })
    .then(function (r) { if (!r.ok) throw new Error("no binder"); return r.json(); })
    .then(function (health) {
      hostReady = true;
      setParentOrigins(health.parentOrigins);
      catalog = Array.isArray(health.catalog) ? health.catalog : (health.intents || []).map(function (name) { return { name: name }; });
      asks = (Array.isArray(health.asks) ? health.asks : []).filter(function (d) { return d && typeof d.name === "string"; });
      // Framed by a host (?instafy_host=): its first layout says whether it takes asks, so wait for it briefly.
      var layoutFirst = asks.length && embedded() && hostQuery && !hostLayout
        ? new Promise(function (resolve) {
          var done = function () { clearTimeout(timer); resolve(); };
          var timer = setTimeout(function () { var i = layoutWaiters.indexOf(done); if (i >= 0) layoutWaiters.splice(i, 1); resolve(); }, LAYOUT_WAIT_MS);
          layoutWaiters.push(done);
        })
        : null;
      return Promise.all([startSession(), layoutFirst]).then(function (both) {
        var cookieSet = both[0];
        syncAsks();
        hasToken = !health.token || cookieSet || !!health.viewer;
        finishReady({ connected: true, host: health.host, site: health.site, executors: health.executors, tokenRequired: !!health.token, hasToken: hasToken });
        openEvents(token && !cookieSet ? token : "", health.lastEventId);
        return loadRecords();
      });
    })
    .catch(function () {
      loadStaticRecords().then(function () { setParentOrigins([]); });
      // Without a binder, a parent hello (Studio pane) can still resolve ready; otherwise resolve as offline.
      setTimeout(function () { if (!catalog) { catalog = []; finishReady({ connected: false }); } }, 1500);
    })
    .then(poll);
})();
