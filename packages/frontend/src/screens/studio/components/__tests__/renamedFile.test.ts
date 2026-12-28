import { describe, expect, it } from "vitest";
import { renamedFile, wholeFileLines } from "../renamedFile";

const PAGE = ["<!doctype html>", "<title>Corner Bakery</title>", "<h1>Corner Bakery</h1>", "<p>Fresh bread.</p>", "</html>"];

function created(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..53e4a1b", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@`, ...lines.map((line) => `+${line}`), "",
  ].join("\n");
}

function deleted(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`, "deleted file mode 100644", "index 53e4a1b..0000000", `--- a/${path}`, "+++ /dev/null",
    `@@ -1${lines.length === 1 ? "" : `,${lines.length}`} +0,0 @@`, ...lines.map((line) => `-${line}`), "",
  ].join("\n");
}

describe("the lines of a file a diff adds or removes whole", () => {
  it("reads them from the diff of a new file and of a deleted one", () => {
    expect(wholeFileLines(created("home.html", PAGE))).toEqual(PAGE);
    expect(wholeFileLines(deleted("index.html", PAGE))).toEqual(PAGE);
    expect(wholeFileLines(created("one.txt", ["only line"]))).toEqual(["only line"]);
  });

  it("keeps lines that look like the diff's own", () => {
    const lines = ["-- a comment", "++ b", "@@ -1 +1 @@", "diff --git a/x b/x"];
    expect(wholeFileLines(created("notes.sql", lines))).toEqual(lines);
    expect(wholeFileLines(deleted("notes.sql", lines))).toEqual(lines);
  });

  it("leaves git's note on a missing last line break out", () => {
    expect(wholeFileLines(`${created("a.txt", ["a", "b"]).trimEnd()}\n\\ No newline at end of file\n`)).toEqual(["a", "b"]);
  });

  it("gives none for an edited, an empty or a binary file, and for a diff cut short", () => {
    const edited = ["--- a/a.txt", "+++ b/a.txt", "@@ -1,2 +1,2 @@", " same", "-old", "+new"].join("\n");
    expect(wholeFileLines(edited)).toBeNull();
    expect(wholeFileLines("diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 0000000..e69de29\n")).toBeNull();
    expect(wholeFileLines("diff --git a/a.png b/a.png\nBinary files /dev/null and b/a.png differ\n")).toBeNull();
    expect(wholeFileLines("")).toBeNull();
    expect(wholeFileLines(created("home.html", PAGE).slice(0, -20))).toBeNull();
  });
});

describe("a file a change gave another name", () => {
  const rename = (before: string[] | null, after: string[] | null) =>
    renamedFile([
      { path: "index.html", changeType: "deleted", lines: before },
      { path: "home.html", changeType: "created", lines: after },
    ]);

  it("is one file removed and one added with the same lines, in either order", () => {
    expect(rename(PAGE, PAGE)).toEqual({ from: "index.html", to: "home.html", added: 0, removed: 0 });
    expect(
      renamedFile([
        { path: "home.html", changeType: "created", lines: PAGE },
        { path: "index.html", changeType: "deleted", lines: PAGE },
      ]),
    ).toEqual({ from: "index.html", to: "home.html", added: 0, removed: 0 });
  });

  it("counts only the lines that changed on the way", () => {
    const renamedBakery = PAGE.map((line) => line.replace("Corner Bakery", "Ana's Oven"));
    expect(rename(PAGE, renamedBakery)).toEqual({ from: "index.html", to: "home.html", added: 2, removed: 2 });
    expect(rename(PAGE, [...PAGE.slice(0, 3), "<p>Open daily.</p>", ...PAGE.slice(3)])).toEqual({
      from: "index.html", to: "home.html", added: 1, removed: 0,
    });
  });

  it("is not two files that share less than half of their lines", () => {
    expect(rename(PAGE, ["<!doctype html>", "a", "b", "c", "</html>"])).toBeNull();
    expect(rename(PAGE, [...PAGE, "1", "2", "3", "4", "5", "6"])).toBeNull();
  });

  it("says nothing without both files' whole text, or of any other two files", () => {
    expect(rename(null, PAGE)).toBeNull();
    expect(rename(PAGE, null)).toBeNull();
    expect(rename([], [])).toBeNull();
    expect(
      renamedFile([
        { path: "a.html", changeType: "changed", lines: PAGE },
        { path: "b.html", changeType: "created", lines: PAGE },
      ]),
    ).toBeNull();
    expect(
      renamedFile([
        { path: "index.html", changeType: "deleted", lines: PAGE },
        { path: "home.html", changeType: "created", lines: PAGE },
        { path: "style.css", changeType: "changed", lines: null },
      ]),
    ).toBeNull();
  });

  it("doesn't compare two large files that differ throughout", () => {
    const many = (word: string) => Array.from({ length: 3_000 }, (_, index) => `${word} ${index}`);
    expect(rename(many("a"), many("b"))).toBeNull();
    // The same large file under another name is quick to tell.
    expect(rename(many("a"), many("a"))).toEqual({ from: "index.html", to: "home.html", added: 0, removed: 0 });
  });
});
