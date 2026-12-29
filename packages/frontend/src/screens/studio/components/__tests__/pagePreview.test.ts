// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import {
  PAGE_PREVIEW_SANDBOX,
  PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS,
  buildPagePreview,
  fileViewFromChat,
  isPagePath,
  pageFileCandidates,
  pageNeedsItsApp,
  pageToView,
  type PagePreviewFile,
} from "../pagePreview";

const base64 = (text: string) => btoa(unescape(encodeURIComponent(text)));
function space(files: Record<string, string>) {
  return vi.fn(async (path: string): Promise<PagePreviewFile | null> => {
    const text = files[path];
    return text === undefined ? null : { contentBase64: base64(text), contentText: text, size: text.length };
  });
}
async function preview(html: string, files: Record<string, string> = {}, path = "index.html") {
  const readFile = space(files);
  const built = await buildPagePreview({ path, html, readFile });
  return { ...built, readFile, page: new DOMParser().parseFromString(built.srcDoc, "text/html") };
}

describe("which files show as a page", () => {
  it("knows a web page by its name", () => {
    expect(["index.html", "a/B.HTM", " x.html "].map(isPagePath)).toEqual([true, true, true]);
    expect(["index.html.erb", "page.tsx", "html", "", null, undefined].map(isPagePath)).not.toContain(true);
  });

  it("leaves an app's or a template's page as code", () => {
    expect(pageNeedsItsApp('<script type="module" src="/src/main.js"></script>')).toBe(true);
    expect(pageNeedsItsApp('<script type="module" src="./main.tsx"></script>')).toBe(true);
    expect(pageNeedsItsApp('<link rel="icon" href="%PUBLIC_URL%/favicon.ico">')).toBe(true);
    expect(pageNeedsItsApp("{% block content %}{% endblock %}")).toBe(true);
    expect(pageNeedsItsApp("<p><%= name %></p>")).toBe(true);
    expect(pageNeedsItsApp('<script src="app.js"></script><p>100% {{ later }}</p>')).toBe(false);
  });

  it("opens a page from the chat as the page, except at lines of its code", () => {
    expect(fileViewFromChat({ path: "index.html" })).toBe("preview");
    expect(fileViewFromChat({ path: "index.html", line: 12 })).toBeUndefined();
    expect(fileViewFromChat({ path: "index.html", range: { from: 3, to: 5 } })).toBeUndefined();
    expect(fileViewFromChat({ path: "index.html", markdownView: "edit" })).toBe("edit");
    expect(fileViewFromChat({ path: "notes.md" })).toBeUndefined();
  });

  it("picks the page a change is there to show", () => {
    expect(pageToView(["css/a.css", "about.html", "index.html"])).toBe("index.html");
    expect(pageToView(["site/index.html", "home.html"])).toBe("home.html");
    expect(pageToView(["notes.md"])).toBeNull();
    expect(pageToView(["index.html", "src/App.tsx"])).toBeNull();
    expect(pageToView(["web/index.html", "web/package.json"])).toBeNull();
  });
});

describe("pageFileCandidates", () => {
  it("reads an address from the page's folder", () => {
    expect(pageFileCandidates("css/a.css?v=2#x", "site")).toEqual(["site/css/a.css"]);
    expect(pageFileCandidates("../img/my%20cat.png", "site/pages")).toEqual(["site/img/my cat.png"]);
    expect(pageFileCandidates("a b.png", "my site")).toEqual(["my site/a b.png"]);
    expect(pageFileCandidates("../../../etc/passwd", "site")).toEqual(["etc/passwd"]);
  });

  it("looks for an address from the site's root in the folders above", () => {
    expect(pageFileCandidates("/a.css", "site/pages")).toEqual(["site/pages/a.css", "site/a.css", "a.css"]);
  });

  it("leaves every other address alone", () => {
    for (const address of ["https://x.test/a.css", "//x.test/a.css", "data:image/png;base64,AA", "mailto:a@b.test", "#top", " "]) {
      expect(pageFileCandidates(address, "site")).toEqual([]);
    }
  });
});

describe("buildPagePreview", () => {
  it("never gives the page Studio's own origin or window", () => {
    expect(PAGE_PREVIEW_SANDBOX).toContain("allow-scripts");
    expect(PAGE_PREVIEW_SANDBOX).not.toMatch(/allow-same-origin|allow-top-navigation/u);
    expect(PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS).not.toMatch(/allow-(?:same-origin|top-navigation|scripts|modals|forms)/u);
  });

  it("leaves a page's scripts out where they may not run, and its own links lead nowhere", async () => {
    const built = await buildPagePreview({
      path: "index.html",
      html: '<script src="a.js"></script><script>x()</script><noscript><p>No scripts</p></noscript><a href="#a">a</a><a href="b.html">b</a><a href="https://x.test/">x</a>',
      readFile: space({ "a.js": "a()" }),
      runScripts: false,
    });
    const page = new DOMParser().parseFromString(built.srcDoc, "text/html");
    expect(built.scriptsLeftOut).toBe(true);
    expect(built.srcDoc).not.toContain("<script");
    expect(page.querySelector("p")?.textContent).toBe("No scripts");
    const [place, file, site] = [...page.querySelectorAll("a")];
    expect(place!.getAttribute("href")).toBe("about:srcdoc#a");
    expect([place!.style.pointerEvents, file!.style.pointerEvents, site!.style.pointerEvents]).toEqual(["", "none", ""]);
    expect(site!.target).toBe("_blank");
    expect((await preview("<p>plain</p>")).scriptsLeftOut).toBe(false);
  });

  it("puts the space's styles, scripts and pictures in the page", async () => {
    const { page, missing, readFile } = await preview(
      `<!doctype html><html><head><link rel="stylesheet" href="css/a.css" media="screen"><script src="js/a.js" defer integrity="x"></script></head>
       <body style="background: url(img/a.png)"><img src="img/a.png"><img srcset="img/a.png 1x, img/b.png 2x"><script src="https://cdn.test/x.js"></script></body></html>`,
      { "css/a.css": '@import "b.css" print;\n.a{background:url("../img/a.png")}', "css/b.css": "p{color:red}", "js/a.js": "run()", "img/a.png": "PNG" },
    );
    const picture = `data:image/png;base64,${base64("PNG")}`;
    const style = page.querySelector("style")!;
    expect(style.getAttribute("media")).toBe("screen");
    expect(style.textContent).toContain(`url("${picture}")`);
    expect(style.textContent).toContain(`@import url("data:text/css;base64,${base64("p{color:red}")}") print;`);
    const script = page.querySelector<HTMLScriptElement>("script[defer]")!;
    expect(script.getAttribute("src")).toBe(`data:text/javascript;base64,${base64("run()")}`);
    expect(script.hasAttribute("integrity")).toBe(false);
    expect([...page.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([picture, picture]);
    expect(page.body.getAttribute("style")).toContain(picture);
    expect(page.querySelector('script[src="https://cdn.test/x.js"]')).not.toBeNull();
    expect(page.doctype).not.toBeNull();
    expect(missing).toEqual([]);
    // The picture is used four times and read once.
    expect(readFile.mock.calls.filter(([path]) => path === "img/a.png")).toHaveLength(1);
  });

  it("never puts anything but web files in the page, whose scripts can read what is in it", async () => {
    const secrets = [".env", ".git/config", "keys/.hidden/a.png", "server.pem", "data.json", "notes.txt", "js", ".png"];
    const { page, missing, readFile } = await preview(
      `${secrets.map((path) => `<img src="${path}"><script src="${path}"></script><link rel="stylesheet" href="${path}">`).join("")}
       <style>@import ".env"; p{background:url(.env)}</style>`,
      Object.fromEntries(secrets.map((path) => [path, "SECRET"])),
    );
    expect(readFile).not.toHaveBeenCalled();
    expect(page.documentElement.outerHTML).not.toContain(base64("SECRET"));
    expect(missing.sort()).toEqual([...secrets].sort());
  });

  it("keeps the page whole where a picture has sizes, a style sheet closes its tag, or the page has a policy", async () => {
    const { page, missing } = await preview(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'self'"><link rel="stylesheet" href="a.css">
       <picture><source srcset="big.webp 2x"><source srcset="https://x.test/b.webp"><img src="small.png"></picture>
       <iframe src="other.html"></iframe><p id="after">after</p>`,
      { "a.css": '/* </style> */ #after{color:red}', "small.png": "PNG", "big.webp": "WEBP", "other.html": "<p>other</p>" },
    );
    expect(page.querySelector('meta[http-equiv="Content-Security-Policy"]')).toBeNull();
    expect(page.querySelector("style")?.textContent).toContain("#after{color:red}");
    expect(page.getElementById("after")?.textContent).toBe("after");
    expect([...page.querySelectorAll("source")].map((source) => source.getAttribute("srcset"))).toEqual(["https://x.test/b.webp"]);
    expect(page.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png/u);
    expect(page.querySelector("iframe")?.hasAttribute("src")).toBe(false);
    expect(missing).toEqual(["other.html"]);
  });

  it("runs a module that loads no other file", async () => {
    const { page, missing } = await preview('<script type="module" src="a.js"></script>', {
      "a.js": 'import confetti from "https://cdn.test/confetti.js"; export const API = "/api"; const from = "./x";',
    });
    expect(missing).toEqual([]);
    expect(page.querySelector('script[type="module"]')?.getAttribute("src")).toMatch(/^data:text\/javascript/u);
  });

  it("is not kept busy by text made to do that", async () => {
    const long = (text: string) => text.repeat(Math.ceil(200_000 / text.length));
    const started = performance.now();
    for (const css of ["url(", "url( ", 'url("', "@import a", "@import  ", "@import url( '"]) {
      await preview(`<style>${long(css)}</style>`);
    }
    for (const html of ["<script src=a", "<script ", "<script src=a.b.", "<%", "{% ", "%VITE_"]) pageNeedsItsApp(long(html));
    await preview('<script type="module" src="a.js"></script>', { "a.js": long("import  ") });
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("names the files it can't show, and says nothing of other sites", async () => {
    const { missing } = await preview(
      `<link rel="stylesheet" href="gone.css"><img src="gone.png"><img src="https://x.test/a.png">
       <script type="module" src="app.js"></script>`,
      { "app.js": 'import { a } from "./a.js"; a();' },
    );
    expect(missing.sort()).toEqual(["app.js", "gone.css", "gone.png"]);
  });

  it("keeps the page's addresses off Studio's own, and starts with its own script", async () => {
    const { page } = await preview(
      '<html><head><meta http-equiv="refresh" content="0; url=other.html"><title>x</title></head><body><a href="b.html">b</a></body></html>',
      {},
      "my site/index.html",
    );
    expect(page.querySelector("base")!.getAttribute("href")).toBe("https://space-page.invalid/my%20site/");
    expect(page.head.firstElementChild?.tagName).toBe("SCRIPT");
    expect(page.head.firstElementChild?.textContent).toContain("localStorage");
    expect(page.querySelector("meta[http-equiv]")).toBeNull();
  });

  it("reads nothing for a page whose addresses start on another site", async () => {
    const { page, readFile } = await preview('<base href="https://x.test/"><img src="a.png">', { "a.png": "PNG" });
    expect(readFile).not.toHaveBeenCalled();
    expect(page.querySelector("base")!.getAttribute("href")).toBe("https://x.test/");
  });

  it("stops at its limit of files", async () => {
    const names = Array.from({ length: 70 }, (_, index) => `p${index}.png`);
    const { missing, readFile } = await preview(
      names.map((name) => `<img src="${name}">`).join(""),
      Object.fromEntries(names.map((name) => [name, "x"])),
    );
    expect(readFile).toHaveBeenCalledTimes(60);
    expect(missing).toHaveLength(10);
  });
});
