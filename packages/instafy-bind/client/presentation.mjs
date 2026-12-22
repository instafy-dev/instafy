// SPDX-License-Identifier: AGPL-3.0-only
// A page can advertise support before it needs any of the presentation code.
export function createPresentation({ custom, emit, num, lastFix, sendFollow }) {
  // ---- follow mode. Studio → page: present {on, share:{location}}, apply-view {seq, payload, from,
  // smooth}, apply-tap {payload, from}; page → Studio: view {seq, payload} (≤ 2 KB, ≤ 10/s, the latest wins, with a
  // trailing send), tap {seq, payload:{x, y, at}}, interact (the person's own wheel, touch or keys). Only between the
  // page and the host that sent the layout; a presenting page never applies views, so nothing echoes.
  var VIEW_MAX_BYTES = 2048, VIEW_GAP_MS = 100, VIEW_POLL_MS = 500, TAP_GAP_MS = 200, INTERACT_GAP_MS = 300, QUIET_MS = 400;
  var HOST_PARAMS = ["instafy_host"];
  var presenting = false, shareLocation = false, viewSeq = 0, lastView = null, lastViewAt = -Infinity, viewTimer = null, viewPoll = null;
  var following = false, touchedAt = -Infinity, lastInteract = -Infinity, lastTap = -Infinity;
  function now() { return Date.now(); }
  function bytes(o) { try { return new TextEncoder().encode(JSON.stringify(o)).length; } catch (e) { return Infinity; } }
  function later(fn) { if (typeof requestAnimationFrame === "function") requestAnimationFrame(function () { requestAnimationFrame(fn); }); else setTimeout(fn, 32); }
  /** the query's parts, as written (no re-encoding) */
  function queryParts(search) { return String(search || "").replace(/^\?/, "").split("&").filter(Boolean); }
  function isHostPart(part) { var k = part.split("=")[0]; try { k = decodeURIComponent(k); } catch (e) { /* */ } return HOST_PARAMS.indexOf(k) >= 0; }
  /** the query without the host's own markers (?instafy_host=studio): every viewer has those */
  function cleanSearch(search) {
    var parts = queryParts(search).filter(function (x) { return !isHostPart(x); });
    return parts.length ? "?" + parts.join("&") : "";
  }
  /** a presenter's query with this frame's own host markers kept */
  function withHostParams(search) {
    var parts = queryParts(cleanSearch(search)).concat(queryParts(location.search).filter(isHostPart));
    return parts.length ? "?" + parts.join("&") : "";
  }
  function scrollMax() {
    var d = document.documentElement || {}, b = document.body || {};
    return Math.max(0, Math.max(d.scrollHeight || 0, b.scrollHeight || 0) - (window.innerHeight || 0));
  }
  function scrollTop() { return window.scrollY || window.pageYOffset || 0; }
  /** fixed or sticky, itself or inside such an element: it sits in the same place whatever the scroll, so it can't say where the page is */
  function pinned(el) {
    if (typeof window.getComputedStyle !== "function") return false;
    for (var n = el, i = 0; n && i < 40 && n !== document.body && n !== document.documentElement; n = n.parentElement, i++) {
      var pos = "";
      try { pos = window.getComputedStyle(n).position; } catch (e) { /* */ }
      if (pos === "sticky" || pos === "fixed") return true;
    }
    return false;
  }
  /** the nearest element (the anchor itself or one around it) that scrolls sideways: a wide table on a phone */
  function sideScroller(el) {
    if (!el || typeof window.getComputedStyle !== "function") return null;
    for (var n = el, i = 0; n && i < 40 && n !== document.body && n !== document.documentElement; n = n.parentElement, i++) {
      if (!(n.scrollWidth > n.clientWidth + 1)) continue;
      var ox = "";
      try { ox = window.getComputedStyle(n).overflowX; } catch (e) { /* */ }
      if (ox === "auto" || ox === "scroll") return n;
    }
    return null;
  }
  /**
   * The element with an id at the top of the window (a row, a section) and where the window's top is in its heights:
   * 0..1 inside it, negative when it starts below the top. Sticky and fixed elements (a toolbar with a filter) never
   * count. At the very top of the page there is no anchor: the scroll position (0) says it all.
   */
  function anchorNow() {
    if (scrollTop() < 1) return null;
    var list = document.querySelectorAll ? document.querySelectorAll("[id]") : [];
    var H = window.innerHeight || 0, cross = [], below = [];
    for (var i = 0; i < list.length && i < 3000; i++) {
      var el = list[i];
      if (!el.id || el === document.documentElement || el === document.body || /^instafy-bind/.test(el.id)) continue;
      var r = el.getBoundingClientRect();
      if (!r || !r.height || r.bottom <= 0 || r.top >= H) continue;
      (r.top <= 0 ? cross : below).push({ el: el, r: r });
    }
    cross.sort(function (x, y) { return x.r.height - y.r.height; });
    below.sort(function (x, y) { return x.r.top - y.r.top; });
    var all = cross.concat(below);
    for (var j = 0; j < all.length && j < 50; j++) {
      var hit = all[j];
      if (pinned(hit.el)) continue;
      var o = Math.max(-1000, Math.min(1, -hit.r.top / hit.r.height));
      return { el: hit.el, a: String(hit.el.id).slice(0, 100), o: Math.round(o * 1000) / 1000 };
    }
    return null;
  }
  function numbersIn(text) { return (String(text).match(/-?\d{1,3}\.\d{3,}/g) || []).map(Number); }
  /** does the payload carry the position this page was given (lat and lng to 4 decimals, about 11 m)? */
  function hasFix(p) {
    if (shareLocation || !lastFix()) return false;
    var n = numbersIn(JSON.stringify(p));
    var near = function (v) { return n.some(function (x) { return Math.abs(x - v) < 0.0001; }); };
    return near(lastFix().lat) && near(lastFix().lng);
  }
  function viewNow() {
    var p = { k: "page" };
    if (custom.auto) {
      var h = String(location.hash || "");
      p.path = String(location.pathname || "/");
      p.q = cleanSearch(location.search);
      p.h = h.length > 1 ? h : "";
      var a = anchorNow();
      if (a) {
        p.a = a.a; p.o = a.o;
        var side = sideScroller(a.el), wide = side ? side.scrollWidth - side.clientWidth : 0;
        if (wide > 0) p.sx = Math.round(Math.min(1, Math.max(0, side.scrollLeft / wide)) * 10000) / 10000;
      }
      var max = scrollMax();
      p.sy = max ? Math.round(Math.min(1, Math.max(0, scrollTop() / max)) * 10000) / 10000 : 0;
    }
    if (custom.get) {
      try { var s = custom.get(); if (s !== undefined) p.s = JSON.parse(JSON.stringify(s)); } catch (e) { console.warn("[instafy-bind] follow get() failed", e); }
    }
    // the viewer's own position stays home. Once this page was given one, the address and the page's own state may hold
    // it in any form (rounded, a geohash, custom state), so they go unless the presenter shares location or the page
    // said its view never holds it (follow({locationFree: true})); the scroll position stays
    if (lastFix() && !shareLocation && !custom.locationFree) {
      if (p.q || p.h || "s" in p) p.withheld = ["location"];
      delete p.q; delete p.h; delete p.s;
    }
    if (hasFix(p)) { delete p.q; delete p.h; delete p.s; p.withheld = ["location"]; if (hasFix(p)) return null; }
    // ≤ 2 KB: the hash first, then the query, then the page's own state
    ["h", "q", "s"].forEach(function (k) { if (bytes(p) > VIEW_MAX_BYTES && k in p) { delete p[k]; p.trimmed = true; } });
    return bytes(p) <= VIEW_MAX_BYTES ? p : null;
  }
  function flushView() {
    if (!presenting) return false;
    if (viewTimer) { clearTimeout(viewTimer); viewTimer = null; }
    var p = viewNow();
    if (!p) return false;
    var key = JSON.stringify(p);
    if (key === lastView) return false;
    lastView = key; lastViewAt = now();
    return sendFollow({ source: "instafy-bind", v: 1, type: "view", seq: ++viewSeq, payload: p });
  }
  /** the view may have changed: send it, at most every 100 ms (the latest wins, with a trailing send) */
  function viewChanged() {
    if (!presenting || viewTimer) return;
    var wait = VIEW_GAP_MS - (now() - lastViewAt);
    if (wait <= 0) { flushView(); return; }
    viewTimer = setTimeout(function () { viewTimer = null; flushView(); }, wait);
  }
  function stopPresenting() {
    presenting = false; lastView = null;
    if (viewTimer) { clearTimeout(viewTimer); viewTimer = null; }
    if (viewPoll) { clearInterval(viewPoll); viewPoll = null; }
  }
  function onFollow(d) {
    if (d.type === "present") {
      if (d.on === true) {
        presenting = true; following = false; lastView = null;
        shareLocation = !!(d.share && d.share.location === true);
        // a page that changes its query with replaceState fires no event: look again twice a second
        if (!viewPoll) viewPoll = setInterval(viewChanged, VIEW_POLL_MS);
        flushView();
      } else stopPresenting();
      emit("present", { on: presenting, share: { location: shareLocation } });
      return;
    }
    if (presenting) return; // a presenter never follows, so nothing echoes
    var from = d.from && typeof d.from === "object" && typeof d.from.name === "string" ? { name: d.from.name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 40) } : null;
    if (d.type === "apply-view") {
      var smooth = d.smooth !== false;
      if (smooth && now() - touchedAt < QUIET_MS) return; // one already in flight must not yank the person's own scroll
      var p = d.payload;
      if (!p || typeof p !== "object" || p.k !== "page" || bytes(p) > VIEW_MAX_BYTES) return;
      following = true;
      applyView(p, smooth, from);
      return;
    }
    if (d.type === "apply-tap") showRipple(d.payload, from);
  }
  /**
   * A presenter's path, only as a path of this same site: anything that would leave it (//host, /\\host, a tab or
   * newline the URL parser drops, a scheme) keeps the follower where it is.
   */
  function samePath(path) {
    if (typeof path !== "string" || path.length > 1024 || path.charAt(0) !== "/" || path.charAt(1) === "/" || /[\\\u0000-\u001f\u007f]/.test(path)) return location.pathname;
    try {
      var u = new URL(path, location.href);
      return u.origin === location.origin ? u.pathname : location.pathname;
    } catch (e) { return location.pathname; }
  }
  function applyView(p, smooth, from) {
    if (typeof p.path === "string" || typeof p.q === "string" || typeof p.h === "string") {
      var path = samePath(p.path);
      // the presenter's address: no query or hash in the view means none
      var q = withHostParams(typeof p.q === "string" ? p.q : "");
      var h = typeof p.h === "string" && p.h ? (p.h.charAt(0) === "#" ? p.h : "#" + p.h) : "";
      if (path + q + h !== location.pathname + location.search + location.hash) {
        // another page of a multi-page site: go there (the next view finds it); a single-page app re-renders on popstate
        if (path !== location.pathname && !custom.apply) {
          try { var to = new URL(path + q + h, location.href); if (to.origin === location.origin) location.replace(to.pathname + to.search + to.hash); } catch (e) { /* */ }
          return;
        }
        var hashOnly = path === location.pathname && q === location.search;
        try {
          history.replaceState(history.state, "", path + q + h);
          window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
          if (hashOnly) window.dispatchEvent(new HashChangeEvent("hashchange"));
        } catch (e) { console.warn("[instafy-bind] apply view:", e && e.message); }
      }
    }
    if (custom.apply && "s" in p) { try { custom.apply(p.s, { from: from, smooth: smooth }); } catch (e) { console.warn("[instafy-bind] follow apply() failed", e); } }
    emit("view", { payload: p, from: from, smooth: smooth });
    if (p.a == null && typeof p.sy !== "number") return;
    // after the page re-rendered the new query: the same row at the top, else the same share of the page
    later(function () {
      var el = typeof p.a === "string" && document.getElementById ? document.getElementById(p.a) : null, top = null;
      if (el) { var r = el.getBoundingClientRect(); top = scrollTop() + r.top + (typeof p.o === "number" ? p.o : 0) * r.height; }
      else if (typeof p.sy === "number") top = p.sy * scrollMax();
      if (top != null && typeof window.scrollTo === "function") window.scrollTo({ top: Math.max(0, Math.round(top)), behavior: smooth ? "smooth" : "auto" });
      // the same columns of a wide table that scrolls sideways
      var side = el && typeof p.sx === "number" ? sideScroller(el) : null, wide = side ? side.scrollWidth - side.clientWidth : 0;
      if (wide > 0) side.scrollLeft = Math.round(Math.min(1, Math.max(0, p.sx)) * wide);
    });
  }
  var RIPPLE_CSS = ".instafy-bind-ripple{position:fixed;width:0;height:0;pointer-events:none;z-index:2147483646}" +
    ".instafy-bind-ripple i{position:absolute;left:-22px;top:-22px;width:44px;height:44px;box-sizing:border-box;border-radius:50%;" +
    "border:3px solid var(--bind-ripple,#2563eb);animation:instafy-bind-ripple 1.2s ease-out forwards}" +
    ".instafy-bind-ripple span{position:absolute;left:0;top:26px;transform:translateX(-50%);white-space:nowrap;padding:2px 8px;" +
    "border-radius:999px;background:var(--bind-ripple,#2563eb);color:#fff;font:600 12px/1.4 system-ui,sans-serif}" +
    "@keyframes instafy-bind-ripple{from{transform:scale(.35);opacity:1}to{transform:scale(1.6);opacity:0}}" +
    "@media (prefers-reduced-motion:reduce){.instafy-bind-ripple i{animation:none;opacity:.8}}";
  /** the presenter tapped: a ring with their name for 1.2 s, on the same element when this page has it */
  function showRipple(t, from) {
    if (!t || typeof t !== "object" || !document.createElement) return;
    var x = null, y = null;
    var at = t.at && typeof t.at === "object" ? t.at : null;
    var el = at && typeof at.id === "string" && document.getElementById ? document.getElementById(at.id) : null;
    if (el) { var r = el.getBoundingClientRect(); x = r.left + (num(at.fx, 0, 1) || 0) * r.width; y = r.top + (num(at.fy, 0, 1) || 0) * r.height; }
    else if (num(t.x, 0, 1) != null && num(t.y, 0, 1) != null) { x = t.x * (window.innerWidth || 0); y = t.y * (window.innerHeight || 0); }
    if (x == null) return;
    if (!document.getElementById("instafy-bind-ripple-style")) {
      var style = document.createElement("style");
      style.id = "instafy-bind-ripple-style";
      style.textContent = RIPPLE_CSS;
      document.head.appendChild(style);
    }
    var ring = document.createElement("div");
    ring.className = "instafy-bind-ripple";
    ring.setAttribute("aria-hidden", "true");
    ring.style.left = Math.round(x) + "px"; ring.style.top = Math.round(y) + "px";
    ring.appendChild(document.createElement("i"));
    if (from && from.name) { var label = document.createElement("span"); label.textContent = from.name; ring.appendChild(label); }
    document.body.appendChild(ring);
    setTimeout(function () { ring.remove(); }, 1200);
  }
  function ownGesture(e) {
    if (!e || e.isTrusted === false) return false;
    if (e.type === "keydown") return !(e.metaKey || e.ctrlKey || e.altKey) && ["Shift", "Control", "Alt", "Meta", "F6", "Tab", "CapsLock"].indexOf(e.key) < 0;
    return true;
  }
  function onGesture(e) {
    if (!ownGesture(e)) return;
    var t = now();
    touchedAt = t;
    if (!following || presenting || t - lastInteract < INTERACT_GAP_MS) return;
    lastInteract = t;
    sendFollow({ source: "instafy-bind", v: 1, type: "interact" });
  }
  function onTap(e) {
    if (!presenting || !e || e.isTrusted === false || typeof e.clientX !== "number") return;
    var t = now();
    if (t - lastTap < TAP_GAP_MS) return;
    var target = e.target && e.target.closest ? e.target : null;
    // a site marks what shows the viewer's own position with data-instafy-private: a tap there is not shared
    if (target && !shareLocation && target.closest("[data-instafy-private]")) return;
    var W = window.innerWidth || 1, H = window.innerHeight || 1, r3 = function (v) { return Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000; };
    var payload = { x: r3(e.clientX / W), y: r3(e.clientY / H) };
    var host = target && target.closest("[id]");
    if (host && host !== document.body && host !== document.documentElement) {
      var r = host.getBoundingClientRect();
      if (r && r.width && r.height) payload.at = { id: String(host.id).slice(0, 100), fx: r3((e.clientX - r.left) / r.width), fy: r3((e.clientY - r.top) / r.height) };
    }
    lastTap = t;
    sendFollow({ source: "instafy-bind", v: 1, type: "tap", seq: ++viewSeq, payload: payload });
  }
  if (document.addEventListener) {
    ["pointerdown", "wheel", "touchstart", "keydown"].forEach(function (type) { document.addEventListener(type, onGesture, { capture: true, passive: true }); });
    ["pointermove", "touchmove"].forEach(function (type) {
      document.addEventListener(type, function (e) { if (e.isTrusted !== false && (e.type === "touchmove" || e.buttons)) touchedAt = now(); }, { capture: true, passive: true });
    });
    document.addEventListener("click", onTap, { capture: true, passive: true });
    ["resize", "popstate", "hashchange"].forEach(function (type) { window.addEventListener(type, viewChanged, { passive: true }); });
    // capture: a table scrolled sideways scrolls an element, and element scrolls don't bubble
    window.addEventListener("scroll", viewChanged, { passive: true, capture: true });
  }
  return {
    onFollow, viewChanged,
    get presenting() { return presenting; },
    get following() { return following; }
  };
}
