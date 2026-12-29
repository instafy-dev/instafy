// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { chatScrollRows, firstRowBelow, trackChatScrollRows } from "../chatScrollRows";

it("rechecks just the current boundary during a swipe and follows reflow in either direction", () => {
  const scroller = document.createElement("div");
  let shift = 0;
  const measure = vi.fn((index: number) => new DOMRect(0, 100 * index + shift, 300, 90));
  for (let i = 0; i < 400; i++) {
    const row = document.createElement("div");
    row.dataset.chatScrollMessageId = String(i);
    row.getBoundingClientRect = () => measure(i);
    scroller.append(row);
  }
  const rows = chatScrollRows(scroller);
  expect(firstRowBelow(rows, 20_000)?.index).toBe(200);
  measure.mockClear();
  shift = -12;
  expect(firstRowBelow(rows, 20_000)?.rect.top).toBe(19_988);
  expect(measure).toHaveBeenCalledOnce();
  measure.mockClear();
  expect(firstRowBelow(rows, 20_080)?.index).toBe(201);
  expect(measure).toHaveBeenCalledTimes(2);
  expect(firstRowBelow(rows, 20_000)?.index).toBe(200);
  shift = 250;
  expect(firstRowBelow(rows, 20_000)?.index).toBe(197);
  shift = -90;
  expect(firstRowBelow(rows, 20_000)?.index).toBe(201);
  expect(firstRowBelow(rows, 40_000)).toBeUndefined();
  expect(firstRowBelow(rows, -100)?.index).toBe(0);
});

it("reuses row order between scrolls and notices synchronous prepends, reorders and removals", async () => {
  const scroller = document.createElement("div");
  const row = (id: string) => {
    const node = document.createElement("div");
    node.dataset.chatScrollMessageId = id;
    return node;
  };
  const first = row("first");
  const second = row("second");
  scroller.append(second);
  const stop = trackChatScrollRows(scroller);
  const query = vi.spyOn(scroller, "querySelectorAll");
  const rows = () => Array.from(chatScrollRows(scroller));
  expect(rows()).toEqual([second]);
  expect(rows()).toEqual([second]);
  // Text and markup changes inside a message don't move its shell.
  second.innerHTML = "<p>Partial reply</p>";
  expect(rows()).toEqual([second]);
  second.textContent = "Finished reply";
  await Promise.resolve();
  expect(rows()).toEqual([second]);
  expect(query).toHaveBeenCalledOnce();
  scroller.prepend(first);
  expect(rows()).toEqual([first, second]);
  scroller.append(first);
  expect(rows()).toEqual([second, first]);
  second.remove();
  await Promise.resolve();
  expect(rows()).toEqual([first]);
  delete first.dataset.chatScrollMessageId;
  expect(rows()).toEqual([]);
  const group = document.createElement("section");
  group.append(row("nested"));
  scroller.append(group);
  expect(rows()).toEqual([group.firstElementChild]);
  group.remove();
  expect(rows()).toEqual([]);
  stop();
  scroller.append(second);
  expect(rows()).toEqual([second]);
});
