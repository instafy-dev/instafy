import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { installConversationFixture, loadMessages } from "./conversationPerfFixture";

test("a resting chat stops measuring and fast scrolling only measures nearby rows", async ({ page }, testInfo) => {
  const controller = await installConversationFixture(page, "/?scroll");
  await loadMessages(page, 400);
  await expect(page.locator('[data-chat-row-deferred="true"]').first()).toBeAttached();

  const report = await page.getByTestId("chat-message-scroll").evaluate(async (scroller) => {
    const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    scroller.scrollTop = Math.floor(scroller.scrollHeight / 2);
    await pause(600);
    const originalRect = Element.prototype.getBoundingClientRect;
    const originalQuery = Element.prototype.querySelectorAll;
    let reads = 0;
    let scans = 0;
    let events = 0;
    const onScroll = () => { events++; };
    const reset = () => { reads = scans = events = 0; };
    const counters = () => ({ reads, scans, events });
    Element.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute("data-chat-scroll-message-id")) reads++;
      return originalRect.call(this);
    };
    Element.prototype.querySelectorAll = function (this: Element, selector: string) {
      if (this === scroller && selector === "[data-chat-scroll-message-id]") scans++;
      return originalQuery.call(this, selector);
    } as typeof originalQuery;
    scroller.addEventListener("scroll", onScroll);
    try {
      await pause(1100);
      const idle = counters();
      const move = async (count: number, step: number) => {
        reset();
        let previous = await nextFrame();
        const intervals = [];
        for (let i = 0; i < count; i++) {
          scroller.scrollTop += step;
          const time = await nextFrame();
          intervals.push(time - previous);
          previous = time;
        }
        intervals.sort((a, b) => a - b);
        return { ...counters(), p95FrameMs: intervals[Math.floor(intervals.length * 0.95)] };
      };
      const drag = await move(90, -64);
      const jumps = await move(16, 850);
      return { idle, drag, jumps };
    } finally {
      scroller.removeEventListener("scroll", onScroll);
      Element.prototype.getBoundingClientRect = originalRect;
      Element.prototype.querySelectorAll = originalQuery;
    }
  });
  const path = testInfo.outputPath("scroll-measurements.json");
  await writeFile(path, JSON.stringify(report, null, 2));
  await testInfo.attach("scroll-measurements.json", { path, contentType: "application/json" });
  expect(controller.errors).toEqual([]);
  expect(controller.unexpected).toEqual([]);
  expect(report.idle.reads).toBe(0);
  expect(report.idle.scans).toBe(0);
  expect(report.drag.events).toBeGreaterThan(45);
  expect(report.drag.scans).toBeLessThan(report.drag.events);
  expect(report.drag.reads).toBeLessThan(8 * report.drag.events);
  expect(report.jumps.events).toBeGreaterThan(8);
  expect(report.jumps.reads).toBeLessThan(80 * report.jumps.events);

  // Verify the destination after the counters are detached. Skipping the
  // reveal entirely would also give a very low measurement count.
  const destination = await page.getByTestId("chat-message-scroll").evaluate((scroller) => {
    const viewport = scroller.getBoundingClientRect();
    const rows = Array.from(scroller.querySelectorAll("[data-chat-scroll-message-id]"));
    const groups = Array.from(scroller.querySelectorAll(".chat-row-group"));
    const gaps = groups.slice(1).map((group, i) =>
      group.firstElementChild!.getBoundingClientRect().top -
      groups[i].lastElementChild!.getBoundingClientRect().bottom);
    const visible = rows.filter(row => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    });
    const finePointer = matchMedia("(any-pointer: fine)").matches;
    return {
      rows: visible.length,
      deferred: visible.some(row => row.hasAttribute("data-chat-row-deferred")),
      // Protect jumps into deferred rows without repainting every visible message.
      wrongBackgrounds: rows.filter((row, index) => {
        const expected = finePointer && (index === 0 || row.hasAttribute("data-chat-row-deferred"));
        const style = getComputedStyle(row);
        return (style.backgroundAttachment === "fixed" && style.backgroundImage !== "none") !== expected;
      }).length,
      gaps,
      expectedGap: parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.625,
      visibleRounded: visible.every(row => parseFloat(getComputedStyle(row).borderTopLeftRadius) > 0),
      placeholderRadius: getComputedStyle(scroller.querySelector('[data-chat-row-deferred="true"]')!).borderTopLeftRadius,
    };
  });
  expect(destination.rows).toBeGreaterThan(0);
  expect(destination.gaps.length).toBeGreaterThan(0);
  for (const gap of destination.gaps) expect(gap).toBeCloseTo(destination.expectedGap, 1);
  expect(destination.deferred).toBe(false);
  expect(destination.visibleRounded).toBe(true);
  expect(destination.placeholderRadius).toBe("0px");
  expect(destination.wrongBackgrounds).toBe(0);
});
