// SPDX-License-Identifier: AGPL-3.0-only
// Personal GPS is loaded on the first request. The core validates the
// host origin and keeps the privacy guard across presentation changes.
export function createLocation({ locationRoute, rand36, num, remember, toHost }) {
  // ---- location. Inside Studio only Studio calls the browser's geolocation: one prompt for Instafy, and Studio
  // shows which site got the position. A host that says so in its layout (caps.location === "host") answers
  // {source:"instafy-bind", v:1, type:"location-request", payload:{id, watch?, highAccuracy?}} with "location",
  // "location-error" and "location-stop" messages; anywhere else the page asks navigator.geolocation itself.
  var LOCATION_MESSAGES = {
    denied: "Location is blocked. Allow it in the browser's settings, then try again.",
    unavailable: "Your location is not available right now.",
    timeout: "Finding your location took too long. Try again.",
    stopped: "Location is off for this site · turn it on in Studio's menu for this preview.",
    framed: "Location is not available in this preview yet.",
    hidden: "This page is not on screen, so it gets no location."
  };
  var HOST_ANSWER_MS = 90000; // a one-shot request the host never answers (the person may be reading a prompt)
  var locationRequests = new Map(); // id -> {position(p), fail(code), end()}

  // Studio answered "denied": Instafy itself may not use location, and Studio shows where to change that.
  var HOST_DENIED_MESSAGE = "Location is blocked for Instafy. Studio shows how to turn it on.";
  function locationError(code, fromHost) {
    if (!LOCATION_MESSAGES[code]) code = "unavailable";
    var text = fromHost && code === "denied" ? HOST_DENIED_MESSAGE : LOCATION_MESSAGES[code];
    // framed by a page that offers no location: the browser would refuse the frame, and its "allow it in your
    // settings" would send the person to fix the wrong thing. Pages see code "unavailable".
    if (code === "framed") code = "unavailable";
    var err = new Error(text);
    err.name = "LocationError";
    err.code = code;
    return err;
  }
  function readPosition(raw, via) {
    var c = raw && raw.coords;
    if (!c || typeof c !== "object") return null;
    var lat = num(c.latitude, -90, 90), lng = num(c.longitude, -180, 180);
    if (lat == null || lng == null) return null;
    remember({ lat, lng });
    return {
      coords: {
        latitude: lat, longitude: lng, accuracy: num(c.accuracy, 0, 1e7),
        altitude: num(c.altitude, -1e5, 1e6), heading: num(c.heading, 0, 360), speed: num(c.speed, 0, 1e4)
      },
      timestamp: num(raw.timestamp, 0, 1e15) || Date.now(),
      via: via
    };
  }
  function receive(d) {
    // location answers: hostV1OriginOk held them to the origin that sent the layout, and ids are only ever sent there
    var p = d.payload && typeof d.payload === "object" ? d.payload : {};
    var req = typeof p.id === "string" ? locationRequests.get(p.id) : null;
    if (!req) return;
    if (d.type === "location") {
      var pos = readPosition(p, "host");
      if (pos) req.position(pos);
    } else if (d.type === "location-error") {
      req.fail(typeof p.code === "string" ? p.code : "unavailable", true);
    } else if (d.type === "location-stop") {
      req.end();
    }
  }
  function locationId() {
    return "loc_" + rand36(6);
  }
  function browserCode(err) { return err && err.code === 1 ? "denied" : err && err.code === 3 ? "timeout" : "unavailable"; }
  function browserPosition(p) {
    var c = p && p.coords;
    return c ? readPosition({ coords: { latitude: c.latitude, longitude: c.longitude, accuracy: c.accuracy, altitude: c.altitude, heading: c.heading, speed: c.speed }, timestamp: p.timestamp }, "browser") : null;
  }
  function geoOptions(opts) {
    var o = { enableHighAccuracy: !!opts.highAccuracy };
    if (typeof opts.timeout === "number") o.timeout = opts.timeout;
    if (typeof opts.maximumAge === "number") o.maximumAge = opts.maximumAge;
    return o;
  }
  function geo() { return (window.navigator || {}).geolocation || null; }

  function locateOnce(opts) {
    return locationRoute().then(function (via) {
      return new Promise(function (resolve, reject) {
        if (via === "framed") return reject(locationError("framed"));
        if (via === "browser") {
          var g = geo();
          if (!g) return reject(locationError("unavailable"));
          return g.getCurrentPosition(function (p) {
            var pos = browserPosition(p);
            pos ? resolve(pos) : reject(locationError("unavailable"));
          }, function (err) { reject(locationError(browserCode(err))); }, geoOptions(opts));
        }
        var id = locationId();
        var finish = function () { clearTimeout(timer); locationRequests.delete(id); };
        var timer = setTimeout(function () { finish(); toHost("location-stop", { id: id }); reject(locationError("timeout")); },
          typeof opts.timeout === "number" ? opts.timeout : HOST_ANSWER_MS);
        locationRequests.set(id, {
          position: function (pos) { finish(); resolve(pos); },
          fail: function (code, fromHost) { finish(); reject(locationError(code, fromHost)); },
          end: function () { finish(); reject(locationError("stopped")); }
        });
        var payload = { id: id };
        if (opts.highAccuracy) payload.highAccuracy = true;
        if (!toHost("location-request", payload)) { finish(); reject(locationError("unavailable")); }
      });
    });
  }

  /** A watch: callbacks, and an async iterator of positions (the latest unread one is kept). */
  function watchLocation(opts, onPosition, onError) {
    var stopped = false, ended = false, via = null, geoWatch = null, id = null;
    var latest = null, failure = null, waiter = null, located = false;
    function settle() {
      if (!waiter) return;
      var w = waiter;
      if (latest) { waiter = null; var p = latest; latest = null; w.resolve({ value: p, done: false }); }
      else if (failure) { waiter = null; var err = failure; failure = null; w.reject(err); }
      else if (ended) { waiter = null; w.resolve({ value: undefined, done: true }); }
    }
    function position(pos) {
      if (ended) return;
      located = true;
      latest = pos;
      if (onPosition) { try { onPosition(pos); } catch (e) { console.error("[instafy-bind] location callback failed", e); } }
      settle();
    }
    function fail(code, fromHost) {
      if (ended) return;
      var err = locationError(code, fromHost);
      if (onError) { try { onError(err); } catch (e) { console.error("[instafy-bind] location error callback failed", e); } }
      // every error the page hears ends the watch (Studio's broker sends only final ones); a page that wants to
      // retry calls location() again
      failure = err;
      if (geoWatch != null) { var g = geo(); if (g) g.clearWatch(geoWatch); geoWatch = null; }
      end();
    }
    function end() {
      if (ended) return;
      ended = true;
      if (id) locationRequests.delete(id);
      settle();
    }
    var handle = {
      get via() { return via; },
      get active() { return !ended; },
      stop: function () {
        if (stopped) return;
        stopped = true;
        if (via === "host" && id && !ended) toHost("location-stop", { id: id });
        if (geoWatch != null) { var g = geo(); if (g) g.clearWatch(geoWatch); geoWatch = null; }
        end();
      },
      next: function () {
        return new Promise(function (resolve, reject) { waiter = { resolve: resolve, reject: reject }; settle(); });
      },
      "return": function () { handle.stop(); return Promise.resolve({ value: undefined, done: true }); }
    };
    if (typeof Symbol === "function" && Symbol.asyncIterator) handle[Symbol.asyncIterator] = function () { return handle; };
    locationRoute().then(function (route) {
      if (stopped) return;
      via = route;
      if (route === "framed") { fail("framed"); return; }
      if (route === "browser") {
        var g = geo();
        if (!g) { fail("unavailable"); return; }
        geoWatch = g.watchPosition(function (p) { var pos = browserPosition(p); if (pos) position(pos); },
          function (err) {
            // the browser keeps a watch running after "unavailable" or "timeout" (a moved position, a weak signal):
            // once it has found the person, only a refusal ends it
            var code = browserCode(err);
            if (located && code !== "denied") return;
            fail(code);
          }, geoOptions(opts));
        return;
      }
      id = locationId();
      locationRequests.set(id, { position: position, fail: fail, end: end });
      var payload = { id: id, watch: true };
      if (opts.highAccuracy) payload.highAccuracy = true;
      if (!toHost("location-request", payload)) fail("unavailable");
    });
    return handle;
  }

  /**
   * The viewer's position. location({highAccuracy?, timeout?}) → Promise<{coords, timestamp, via}>, rejecting with an
   * Error whose code is denied | unavailable | timeout | stopped | hidden and whose message is fit to show.
   * location({watch: true, onPosition?, onError?}) (or location({watch: true}, onPosition, onError)) → a handle with
   * stop(), via and active, that is also an async iterator: `for await (const pos of watch) …`. Any error ends a watch
   * (the iterator rejects once); Studio pauses it, silently, while the page is hidden.
   */
  function locate(opts, onPosition, onError) {
    opts = opts && typeof opts === "object" ? opts : {};
    if (opts.watch) return watchLocation(opts, typeof opts.onPosition === "function" ? opts.onPosition : onPosition, typeof opts.onError === "function" ? opts.onError : onError);
    return locateOnce(opts);
  }
  window.addEventListener("pagehide", function () {
    locationRequests.forEach(function (_, id) { toHost("location-stop", { id: id }); });
  });


  return { receive, locate };
}
