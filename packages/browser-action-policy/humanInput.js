"use strict";

// Runs inside the browser on the controls the host already highlighted. This
// optional visual cue never receives a selector, a label or a value from the
// page. The persistent instructions and all actions belong to Studio.
function showHumanInputCue(records = globalThis.__instafyHumanInputHighlights) {
  if (!Array.isArray(records) || !records.length || records.length > 8) return;
  let cue;
  try {
    const targets = records.map(record => record.element);
    const boxes = targets.map(element => element.getBoundingClientRect());
    const width = window.innerWidth, height = window.innerHeight;
    const visible = (box, i) => targets[i].isConnected && box.width > 0 && box.height > 0 &&
      targets[i].contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    if (width < 160 || height < 120 || !boxes.every(visible) || matchMedia("(forced-colors: active)").matches) return;

    // Leave the original outlines, targets and surrounding labels legible.
    // Overlapping holes in an even-odd mask would dim parts of the targets.
    const inset = targets.length > 1 ? 4 : 7;
    const holes = boxes.map(b => ({ l: b.left - inset, t: b.top - inset, r: b.right + inset, b: b.bottom + inset }));
    const overlaps = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
    if (holes.some((a, i) => holes.slice(i + 1).some(b => overlaps(a, b)))) return;
    const path = "M0 0H" + width + "V" + height + "H0Z" +
      holes.map(b => "M" + b.l + " " + b.t + "H" + b.r + "V" + b.b + "H" + b.l + "Z").join("");
    const cutout = 'path(evenodd, "' + path + '")';
    if (!CSS.supports("clip-path", cutout) || !CSS.supports("mix-blend-mode", "saturation")) return;
    cue = document.createElement("div");
    cue.inert = true;
    cue.setAttribute("aria-hidden", "true");
    cue.style.cssText = "all:initial!important;display:contents!important;pointer-events:none!important";
    const root = cue.attachShadow({ mode: "closed" });
    // Keep both layers outside a stacking context so WebKit also blends
    // the neutral color with the page. Dimming is separate from saturation.
    const shade = document.createElement("div");
    shade.style.cssText = "position:fixed;z-index:2147483647;inset:0;pointer-events:none;background:rgba(130,130,130,.94);mix-blend-mode:saturation";
    shade.style.clipPath = cutout;
    root.append(shade);
    const dim = shade.cloneNode(false);
    dim.style.background = "rgba(15,23,42,.16)";
    dim.style.mixBlendMode = "normal";
    root.append(dim);

    // Prefer open space by the first target. Skip the bubble on busy forms
    // rather than hiding instructions or inviting a click on another control.
    const first = holes[0];
    const clear = (x, y) => {
      const area = { l: x - 3, r: x + 103, t: y - 3, b: y + 35 };
      if (area.t < 0 || area.b > height || holes.some(h => overlaps(area, h))) return false;
      const seen = new Set();
      const range = document.createRange();
      for (let dx = 0; dx <= 100; dx += 20) {
        for (const dy of [0, 16, 32]) {
          const el = document.elementFromPoint(x + dx, y + dy);
          if (!el || el.closest("a,button,input,textarea,select,iframe,img,svg,video,canvas,[role=button],[tabindex],[contenteditable]")) return false;
          if (seen.has(el)) continue;
          seen.add(el);
          if (el.childNodes.length > 32) return false;
          for (const node of el.childNodes) {
            if (node.nodeType !== Node.TEXT_NODE) continue;
            range.selectNodeContents(node);
            for (const r of range.getClientRects()) {
              if (overlaps(area, { l: r.left, r: r.right, t: r.top, b: r.bottom })) return false;
            }
          }
        }
      }
      return true;
    };
    const clamp = x => Math.max(8, Math.min(width - 108, x));
    const positions = new Set([clamp((first.l + first.r) / 2 - 50), clamp(first.r - 110)]);
    for (const below of [false, true]) {
      const y = below ? first.b + 10 : first.t - 42;
      const x = Array.from(positions).find(left => clear(left, y));
      if (x === undefined) continue;
      const label = document.createElement("div");
      label.style.cssText = "position:fixed;z-index:2147483647;width:100px;border-radius:16px;background:#075bc3;color:white;box-shadow:0 2px 10px #0003,0 0 0 2px white;font:600 14px/32px system-ui;text-align:center;pointer-events:none";
      label.style.left = x + "px";
      label.style.top = y + "px";
      label.textContent = "Octo paused";
      const tip = document.createElement("span");
      tip.style.cssText = "position:absolute;width:12px;height:12px;transform:rotate(45deg);background:inherit";
      tip.style.left = Math.max(12, Math.min(76, (first.l + first.r) / 2 - x - 6)) + "px";
      tip.style.top = below ? "-6px" : "26px";
      label.append(tip);
      root.append(label);
      break;
    }
    records[0].cue = cue;
    document.documentElement.append(cue);
    // Fall back to the element-bound outlines on interaction or layout changes.
    // No focus changes, value reads or keyboard handlers.
    const dismiss = () => {
      cue.remove();
      window.removeEventListener("click", dismiss, true);
      window.removeEventListener("scroll", dismiss, true);
    };
    window.addEventListener("click", dismiss, { capture: true, once: true });
    window.addEventListener("scroll", dismiss, { capture: true, once: true });
    const end = performance.now() + 10000;
    const check = () => {
      if (!cue.isConnected || performance.now() >= end || width !== innerWidth || height !== innerHeight ||
          !targets.every((element, i) => {
            const rect = element.getBoundingClientRect(), box = boxes[i];
            return rect.x === box.x && rect.y === box.y && rect.width === box.width &&
              rect.height === box.height && visible(rect, i);
          })) return dismiss();
      setTimeout(check, 100);
    };
    setTimeout(check, 100);
  } catch {
    // Older engines and detached documents retain their plain outlines.
    cue?.remove();
  }
}

if (typeof module === "object" && module && module.exports) module.exports = { showHumanInputCue };
else globalThis.__instafyBrowserHumanInput = { showHumanInputCue };
