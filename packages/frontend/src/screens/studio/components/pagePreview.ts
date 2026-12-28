import type { OpenWorkspaceFileEventDetail } from "./useFilesPanelViewerState";

/**
 * A web page of the space shown as the page, not as its code (docs/Previews.md,
 * "A page's own file"). Studio has the page's text and reads the files it uses
 * from the space, so the page it shows is one document with those files in it:
 * nothing is served, and nothing runs with access to Studio.
 */

/**
 * What the page's frame may do. Never `allow-same-origin`: the page was written
 * by an agent, a teammate or an imported project, and without it the frame has
 * an origin of its own, with no way to Studio's session, storage or document.
 */
export const PAGE_PREVIEW_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";

/** In the phone apps the page runs no scripts, which keeps it away from the app's own functions. */
export const PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS = "allow-popups allow-popups-to-escape-sandbox";

/** The message the page sends when a link to another file of the space is pressed. */
export const PAGE_LINK_MESSAGE = "instafy:page-link";

/**
 * Where the page's own relative addresses point: a host that can never exist
 * (RFC 6761). Without it they would resolve to Studio's own address.
 */
const PAGE_ORIGIN = "https://space-page.invalid";

const MAX_FILES = 60;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const READS_AT_ONCE = 6;
/** Style sheets that import style sheets: how deep it follows them. */
const MAX_STYLE_DEPTH = 3;
/** An app's or a template's page shows what it is near its start. */
const APP_MARKS_WITHIN = 20_000;

export function isPagePath(path: string | null | undefined): boolean {
  return /\.html?$/iu.test(path?.trim() ?? "");
}

/**
 * The page is one file of an app or a template, which shows nothing by itself:
 * it loads sources a browser can't run, or holds places a server or a build
 * fills in. Its code is what there is to see.
 */
export function pageNeedsItsApp(html: string): boolean {
  const start = html.slice(0, APP_MARKS_WITHIN);
  return (
    /<script\b[^>]{0,500}?\ssrc\s{0,5}=\s{0,5}["']?(?:\/src\/|[^"'\s>]{1,300}\.(?:tsx?|jsx|vue|svelte)\b)/iu.test(start) ||
    /%PUBLIC_URL%|%VITE_\w{1,100}%|<%[\s\S]{0,500}?%>|\{%[\s\S]{0,500}?%\}/u.test(start)
  );
}

/**
 * The view a file opens in from a chat: a web page as the page, unless the
 * request names a view or points at lines of its code.
 */
export function fileViewFromChat(
  detail: Pick<OpenWorkspaceFileEventDetail, "path" | "markdownView" | "line" | "range">,
): "edit" | "preview" | undefined {
  if (detail.markdownView) return detail.markdownView;
  return isPagePath(detail.path) && !detail.line && !detail.range?.from ? "preview" : undefined;
}

/** Files that make a change an app's, whose page only shows once the app runs. */
const APP_FILE = /(?:^|\/)(?:package\.json|vite\.config\.[cm]?[jt]s)$|\.(?:tsx|jsx|vue|svelte)$/iu;

/**
 * The page a turn's changed files are there to show, for "View page": the
 * `index.html` nearest the top, else the page nearest the top. Null without
 * one, and for an app's files.
 */
export function pageToView(paths: readonly string[]): string | null {
  if (paths.some((path) => APP_FILE.test(path))) return null;
  const depth = (path: string) => path.split("/").length;
  const isIndex = (path: string) => (/(?:^|\/)index\.html?$/iu.test(path) ? 0 : 1);
  const [page] = paths
    .filter(isPagePath)
    .sort((a, b) => depth(a) - depth(b) || isIndex(a) - isIndex(b));
  return page ?? null;
}

/** One file as the preview needs it. */
export type PagePreviewFile = { contentBase64: string; contentText: string | null; size: number };
export type ReadPagePreviewFile = (path: string) => Promise<PagePreviewFile | null>;

export type PagePreview = {
  srcDoc: string;
  /** Files of the space the page uses that could not be shown with it, as the page names them. */
  missing: string[];
  /** The page has scripts, and they were left out. */
  scriptsLeftOut: boolean;
};

/**
 * What a page is made of. Nothing else of the space goes into it, and nothing
 * from a hidden file or folder: the page's scripts can read what does and send
 * it anywhere, so a page that names `.env` as a picture must not get it.
 */
const PAGE_FILE_TYPES: Record<string, string> = {
  apng: "image/apng", avif: "image/avif", bmp: "image/bmp", css: "text/css", gif: "image/gif", ico: "image/x-icon",
  jpeg: "image/jpeg", jpg: "image/jpeg", js: "text/javascript", m4a: "audio/mp4", m4v: "video/mp4", mjs: "text/javascript",
  mov: "video/quicktime", mp3: "audio/mpeg", mp4: "video/mp4", ogg: "audio/ogg", ogv: "video/ogg", otf: "font/otf",
  png: "image/png", svg: "image/svg+xml", ttf: "font/ttf", vtt: "text/vtt", wav: "audio/wav", webm: "video/webm",
  webp: "image/webp", woff: "font/woff", woff2: "font/woff2",
};

function pageFileType(path: string): string | null {
  const extension = /(?:^|\/)[^./][^/]*\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase();
  if (!extension || path.split("/").some((part) => part.startsWith("."))) return null;
  return Object.hasOwn(PAGE_FILE_TYPES, extension) ? PAGE_FILE_TYPES[extension]! : null;
}

function toBase64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The space's files an address in `fromFolder` can mean, best first; none for
 * an address of its own (`https:`, `data:`, `//host`), an empty one or a place
 * in the page. One from the site's root ("/style.css") means the page's folder,
 * or a folder above it: a page doesn't say where its site starts.
 */
export function pageFileCandidates(address: string, fromFolder: string): string[] {
  const trimmed = address.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return [];
  }
  const resolve = (folder: string, relative: string): string | null => {
    const root = `${PAGE_ORIGIN}/${folder.split("/").map(encodeURIComponent).join("/")}`;
    try {
      const { pathname } = new URL(relative, root.endsWith("/") ? root : `${root}/`);
      return decodeURIComponent(pathname).replace(/^\/+/u, "") || null;
    } catch {
      return null;
    }
  };
  if (!trimmed.startsWith("/")) {
    const path = resolve(fromFolder, trimmed);
    return path ? [path] : [];
  }
  const folders = fromFolder.split("/").filter(Boolean);
  const candidates: string[] = [];
  for (let length = folders.length; length >= 0; length -= 1) {
    const path = resolve(folders.slice(0, length).join("/"), trimmed.replace(/^\/+/u, ""));
    if (path && !candidates.includes(path)) candidates.push(path);
  }
  return candidates;
}

function folderOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

/**
 * Runs inside the page, before its own code. A frame with an origin of its own
 * has no storage, which would stop a page that keeps a list there at its first
 * line, so it gets one that lasts as long as the view. Links to a place in the
 * page scroll, links to another file of the space ask Studio to show it, and
 * other links open outside. A form that goes nowhere stays where it is.
 */
const PAGE_SCRIPT = `(() => {
  const origin = ${JSON.stringify(PAGE_ORIGIN)};
  for (const name of ["localStorage", "sessionStorage"]) {
    try { void window[name].length; continue; } catch { /* none here */ }
    const items = new Map();
    const store = {
      getItem: (key) => items.has(String(key)) ? items.get(String(key)) : null,
      setItem: (key, value) => { items.set(String(key), String(value)); },
      removeItem: (key) => { items.delete(String(key)); },
      clear: () => { items.clear(); },
      key: (index) => [...items.keys()][index] ?? null,
      get length() { return items.size; },
    };
    try { Object.defineProperty(window, name, { configurable: true, value: store }); } catch { /* as it was */ }
  }
  addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.composedPath().find((node) => node instanceof Element && node.matches("a[href], area[href]"));
    if (!link) return;
    const address = (link.getAttribute("href") || "").trim();
    if (address.startsWith("#")) {
      event.preventDefault();
      let name = address.slice(1);
      try { name = decodeURIComponent(name); } catch { /* as it is written */ }
      try { location.hash = address; } catch { /* scrolls anyway */ }
      const place = name && (document.getElementById(name) || document.getElementsByName(name)[0]);
      if (place) place.scrollIntoView(); else if (!name || name === "top") scrollTo(0, 0);
      return;
    }
    let target;
    try { target = new URL(address, document.baseURI); } catch { event.preventDefault(); return; }
    if (target.origin === origin) {
      event.preventDefault();
      parent.postMessage({ type: ${JSON.stringify(PAGE_LINK_MESSAGE)}, address }, "*");
    } else if (/^https?:$/.test(target.protocol)) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    }
  });
  addEventListener("submit", (event) => {
    if (event.defaultPrevented || !(event.target instanceof HTMLFormElement)) return;
    const button = event.submitter;
    const address = (button && button.getAttribute("formaction")) || event.target.getAttribute("action") || "";
    let target;
    try { target = new URL(address, document.baseURI); } catch { target = null; }
    if (!target || target.origin === origin) event.preventDefault(); else event.target.setAttribute("target", "_blank");
  });
})();`;

/** Reads each file once, a few at a time, within the preview's limits. */
function createReader(readFile: ReadPagePreviewFile) {
  const files = new Map<string, Promise<PagePreviewFile | null>>();
  const waiting: Array<() => void> = [];
  let running = 0;
  let bytes = 0;
  const read = async (path: string): Promise<PagePreviewFile | null> => {
    if (running >= READS_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      const file = bytes > MAX_TOTAL_BYTES ? null : await readFile(path).catch(() => null);
      if (!file || (file.size > 0 && !file.contentBase64)) return null;
      bytes += file.size;
      return bytes <= MAX_TOTAL_BYTES ? file : null;
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
  return async (candidates: readonly string[]): Promise<{ path: string; file: PagePreviewFile } | null> => {
    for (const path of candidates) {
      if (!pageFileType(path)) continue;
      let pending = files.get(path);
      if (!pending) {
        if (files.size >= MAX_FILES) return null;
        files.set(path, (pending = read(path)));
      }
      const file = await pending;
      if (file) return { path, file };
    }
    return null;
  };
}

/** A module that loads other files by name: they have no address inside the page. */
const LOADS_MODULES = /\b(?:from|import)\s{0,20}\(?\s{0,20}["']\.{0,2}\//u;

/**
 * The places in a style sheet that name another file: `@import …;` and
 * `url(…)`. Every part has a limit, so no text keeps Studio busy; what is
 * longer is no address of a file, and stays as it is.
 */
const STYLE_ADDRESSES =
  /(@import\s{1,20}(?:url\(\s{0,20})?["']?[^"')\s;]{1,1024}(?=["')\s;])[^;]{0,1024};|url\((?:\s{0,20}"[^"]{0,1024}"\s{0,20}|\s{0,20}'[^']{0,1024}'\s{0,20}|[^)"']{0,1024})\))/giu;
const STYLE_IMPORT = /^@import\s{1,20}(?:url\(\s{0,20})?["']?([^"')\s;]{1,1024})["']?\s{0,20}\)?([^;]{0,1024});$/iu;

/** The page without its scripts: its links still scroll, and those to another file of the space lead nowhere then. */
function withoutScripts(page: Document, folder: string): boolean {
  const scripts = page.querySelectorAll("script");
  scripts.forEach((script) => script.remove());
  for (const link of page.querySelectorAll<HTMLElement>("a[href], area[href]")) {
    const address = link.getAttribute("href")?.trim() ?? "";
    if (address.startsWith("#")) {
      link.setAttribute("href", `about:srcdoc${address}`);
    } else if (!address || pageFileCandidates(address, folder).length > 0) {
      link.style.pointerEvents = "none";
    } else {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    }
  }
  // Nothing can answer what a page without scripts would have shown in its place.
  page.querySelectorAll("noscript").forEach((element) => element.replaceWith(...element.childNodes));
  return scripts.length > 0;
}

export async function buildPagePreview({
  path,
  html,
  readFile,
  runScripts = true,
}: {
  path: string;
  html: string;
  readFile: ReadPagePreviewFile;
  /** False in the phone apps ({@link PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS}). */
  runScripts?: boolean;
}): Promise<PagePreview> {
  const page = new DOMParser().parseFromString(html, "text/html");
  const folder = folderOf(path);
  const read = createReader(readFile);
  const missing = new Set<string>();
  const scriptsLeftOut = !runScripts && withoutScripts(page, folder);

  /** The file at `address` as an address that holds it; null where it stays as it is. */
  const inline = async (address: string, fromFolder: string): Promise<string | null> => {
    const candidates = pageFileCandidates(address, fromFolder);
    if (candidates.length === 0) return null;
    const found = await read(candidates);
    if (!found) {
      missing.add(address.trim());
      return null;
    }
    return `data:${pageFileType(found.path)};base64,${found.file.contentBase64}`;
  };

  /** A style sheet's text with the files it names inside it. */
  const inlineStyles = async (css: string, fromFolder: string, depth = 0): Promise<string> => {
    const parts = await Promise.all(
      css.split(STYLE_ADDRESSES).map(
        async (part, index) => {
          if (index % 2 === 0) return part;
          const imported = STYLE_IMPORT.exec(part);
          if (imported) {
            const candidates = pageFileCandidates(imported[1]!, fromFolder);
            if (candidates.length === 0) return part;
            const found = depth < MAX_STYLE_DEPTH ? await read(candidates) : null;
            if (found?.file.contentText == null) {
              missing.add(imported[1]!);
              return "";
            }
            const text = await inlineStyles(found.file.contentText, folderOf(found.path), depth + 1);
            const media = imported[2]!.trim();
            return `@import url("data:text/css;base64,${toBase64(text)}")${media ? ` ${media}` : ""};`;
          }
          const address = part.slice(part.indexOf("(") + 1, -1).trim().replace(/^(["'])([\s\S]*)\1$/u, "$2");
          const held = await inline(address, fromFolder);
          return held ? `url("${held}")` : part;
        },
      ),
    );
    return parts.join("");
  };

  const each = <T extends Element>(selector: string, change: (element: T) => Promise<void>) =>
    [...page.querySelectorAll<T>(selector)].map(change);

  // The page says where its addresses start itself: they are no files of the space.
  const ownBase = page.querySelector("base[href]");
  if (!ownBase || pageFileCandidates(ownBase.getAttribute("href") ?? "", folder).length > 0) {
    ownBase?.remove();
    await Promise.all([
      ...each<HTMLLinkElement>('link[rel~="stylesheet" i][href]', async (link) => {
        const address = link.getAttribute("href") ?? "";
        const candidates = pageFileCandidates(address, folder);
        if (candidates.length === 0) return;
        const found = await read(candidates);
        if (found?.file.contentText == null) {
          missing.add(address.trim());
          return;
        }
        const style = page.createElement("style");
        const media = link.getAttribute("media");
        if (media) style.setAttribute("media", media);
        const css = await inlineStyles(found.file.contentText, folderOf(found.path));
        // In a page those characters would end the style sheet.
        style.textContent = css.replace(/<\/style/giu, "<\\/style");
        link.replaceWith(style);
      }),
      ...each<HTMLStyleElement>("style", async (style) => {
        style.textContent = await inlineStyles(style.textContent ?? "", folder);
      }),
      ...each<HTMLElement>("[style]", async (element) => {
        const style = element.getAttribute("style") ?? "";
        if (/url\(/iu.test(style)) element.setAttribute("style", await inlineStyles(style, folder));
      }),
      // As an address, so `defer`, `async` and modules keep the order the page gives them.
      ...each<HTMLScriptElement>("script[src]", async (script) => {
        const address = script.getAttribute("src") ?? "";
        const candidates = pageFileCandidates(address, folder);
        if (candidates.length === 0) return;
        const found = await read(candidates);
        if (!found || (script.type === "module" && LOADS_MODULES.test(found.file.contentText ?? ""))) {
          missing.add(address.trim());
          return;
        }
        script.removeAttribute("integrity");
        script.removeAttribute("crossorigin");
        script.setAttribute("src", `data:text/javascript;base64,${found.file.contentBase64}`);
      }),
      ...["src", "poster"].flatMap((attribute) =>
        each<HTMLElement>(`:is(img, source, video, audio, input, track)[${attribute}]`, async (element) => {
          const held = await inline(element.getAttribute(attribute) ?? "", folder);
          if (held) element.setAttribute(attribute, held);
        }),
      ),
      // The picture in `src` stands in for the sizes a page offers beside it.
      ...each<HTMLElement>("source[srcset]", async (source) => {
        const [first] = (source.getAttribute("srcset") ?? "").trim().split(/[\s,]/u);
        if (first && pageFileCandidates(first, folder).length > 0) source.remove();
      }),
      ...each<HTMLElement>("img[srcset]", async (image) => {
        const sizes = image.getAttribute("srcset") ?? "";
        const [first] = sizes.trim().split(/\s+/u);
        if (!first || pageFileCandidates(first, folder).length === 0) return;
        image.removeAttribute("srcset");
        const held = image.getAttribute("src") ? null : await inline(first.replace(/,$/u, ""), folder);
        if (held) image.setAttribute("src", held);
      }),
      // A page in a page: it would only show that its address leads nowhere.
      ...each<HTMLElement>(":is(iframe, embed)[src]", async (element) => {
        const address = element.getAttribute("src") ?? "";
        if (pageFileCandidates(address, folder).length === 0) return;
        missing.add(address.trim());
        element.removeAttribute("src");
      }),
    ]);
    const base = page.createElement("base");
    base.setAttribute("href", `${PAGE_ORIGIN}/${folder ? `${folder.split("/").map(encodeURIComponent).join("/")}/` : ""}`);
    page.head.prepend(base);
  }
  // A refresh would leave for another address, which nobody pressed. The page's
  // own policy knows nothing of files inside it, and would block them.
  page.querySelectorAll('meta[http-equiv="refresh" i], meta[http-equiv="content-security-policy" i]')
    .forEach((element) => element.remove());
  if (runScripts) {
    const script = page.createElement("script");
    script.textContent = PAGE_SCRIPT;
    page.head.prepend(script);
  }
  return {
    srcDoc: `${page.doctype ? "<!doctype html>\n" : ""}${page.documentElement.outerHTML}`,
    missing: [...missing],
    scriptsLeftOut,
  };
}
