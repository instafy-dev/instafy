// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileVersion } from "../../../screens/studio/components/fileVersionHistory";
import { documentChangeReview } from "../documentChangeReview";
import Comparison from "../DocumentChangeComparison";

vi.mock("../../../screens/studio/components/fileVersionHistory", () => ({ readFileVersion: vi.fn() }));
const read = vi.mocked(readFileVersion);
const scope = { projectId: "space", originId: "origin", base: "a".repeat(40), head: "b".repeat(40) };
const changed = (path: string) => ({ path, changeType: "changed" as const });

describe("document change review", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function render(path: string, before: string, after: string) {
    read.mockImplementation(async (_, rev) => ({ text: rev === scope.base ? before : after, rev, blobOid: "c".repeat(40) }));
    const group = documentChangeReview.resolve([changed(path)])!;
    await act(async () => root.render(<Comparison {...scope} group={group} beforePath={path} />));
  }
  const highlights = () => [...host.querySelectorAll("mark")].map(node => node.textContent);

  it("recognizes one document without reading it or taking over code and mixed changes", () => {
    for (const ext of ["md", "MARKDOWN", "txt", "csv", "TSV"]) {
      const path = "docs/plan." + ext;
      expect(documentChangeReview.resolve([{ path, changeType: "created" }])).toEqual({
        primaryPath: path, label: "plan." + ext, paths: [path],
      });
    }
    for (const path of ["app.ts", "config.json", "notes.md.ts", "../secrets.txt", ".env.csv"]) {
      expect(documentChangeReview.resolve([changed(path)])).toBeNull();
    }
    expect(documentChangeReview.resolve([changed("plan.md"), changed("app.ts")])).toBeNull();
    expect(documentChangeReview.resolve([{ path: "plan.md", changeType: "deleted" }])).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads only the pinned pair and separates edits around unchanged lines", async () => {
    await render("plan.md", "# Walk\nStart at noon\nPier\nMuseum\nBlue boat",
      "# Walk\nStart at dawn\nPier\nMarket\nMuseum\nRed boat");
    for (const rev of [scope.base, scope.head]) {
      expect(read).toHaveBeenCalledWith({ path: "plan.md", projectId: "space", originId: "origin" }, rev, expect.any(AbortSignal));
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(highlights()).toEqual(["noon", "dawn", "Market", "Blue", "Red"]);
    expect(host.textContent).toContain("Added · Line 4");
    expect(host.textContent).not.toContain("Museum");
  });

  it("compares CSV cells despite escaped quotes, separators and embedded newlines", async () => {
    await render("fees.csv", '\uFEFFCity,Notes,Fee\r\n"Lisbon, PT","Quote ""A""\nDay 1",12\r\n',
      'City,Notes,Fee\n"Lisbon, PT","Quote ""A""\nDay 1",18\n');
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.textContent).toContain("Column 3 · Fee");
    expect(host.textContent).toContain("Before · Row 2");
    expect(highlights()).toEqual(["12", "18"]);
  });

  it("keeps TSV values inert and shows missing fields separately from empty cells", async () => {
    await render("data.tsv", "Place\tNote\nA\t\nB\tLost", "Place\tNote\nA\t<img src=x>\nB");
    expect(host.querySelector("img")).toBeNull();
    expect(highlights()).toEqual(["<img src=x>", "Lost"]);
    expect(host.textContent).toContain("Empty");
    expect(host.textContent).toContain("Removed · Row 3");
  });

  it("falls back to text for malformed CSV and distinguishes formatting-only edits", async () => {
    await render("data.csv", "City,Name", 'City,"Name');
    expect(host.textContent).toContain("Showing plain text");
    await render("data.txt", "Foo\n", "Foo\r\n");
    expect(host.textContent).toContain("Only line endings changed");
  });

  it("bounds the visible changes and keeps a late edit visible even on a very long line", async () => {
    await render("notes.txt", "A\n".repeat(5000), "B\n".repeat(5000));
    expect(host.querySelectorAll("li")).toHaveLength(60);
    expect(host.textContent).toContain("first 60 changes");
    const prefix = "\n".repeat(40_000) + "k".repeat(800_000);
    await render("large.txt", prefix + "🌧", prefix + "🌞");
    expect(highlights()).toEqual(["🌧", "🌞"]);
    expect(host.textContent!.length).toBeLessThan(600);
  });
});
