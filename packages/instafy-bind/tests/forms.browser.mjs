// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanup, makeSite, startBinder } from "./helpers.mjs";

export async function testFormViews(browser) {
  const root = makeSite({});
  fs.cpSync(new URL("../examples/group-order/", import.meta.url), root, { recursive: true });
  const errors = [];
  const binder = await startBinder(root);
  const site = binder.sites[0];
  const a = await browser.newPage({ viewport: { width: 375, height: 812 }, colorScheme: "dark" });
  const b = await browser.newPage();
  const scripts = [];
  a.on("request", req => { if (req.resourceType() === "script") scripts.push(new URL(req.url()).pathname); });
  for (const page of [a, b]) {
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => errors.push(e.message));
  }
  const confirm = async ok => {
    const [job] = site.jobs.pendingConfirmations();
    assert.ok(job, "approval happens outside the page");
    const response = await fetch(binder.url + "/__bind/confirm", {
      method: "POST", headers: { authorization: "Bearer " + binder.adminToken, "content-type": "application/json" },
      body: JSON.stringify({ job: job.id, ok }),
    });
    assert.equal(response.status, 200);
  };
  // Delay the first live stream past a completed action. The submitting page
  // has an empty snapshot and cannot rely on a previous Last-Event-ID.
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  try {
    await a.route("**/__bind/events*", async route => { await gate; await route.continue(); }, { times: 1 });
    const firstSnapshot = a.waitForResponse("**/__bind/records");
    await Promise.all([a.goto(binder.shareUrl(site)), b.goto(binder.shareUrl(site))]);
    await firstSnapshot;
    const choose = a.locator('[data-instafy-action="choose"]');
    const shortcut = a.getByRole("link", { name: "Review the table" });
    assert.equal(await b.locator('a[href="#table-heading"]').isVisible(), false);
    assert.ok((await shortcut.boundingBox()).height >= 44);
    await shortcut.click();
    assert.equal(await a.evaluate(() => document.activeElement.id), "table-heading");
    assert.equal(await a.locator('[data-instafy-action="review"] button').isDisabled(), true);
    await choose.getByLabel("Seat").selectOption("1");
    await choose.getByLabel("Rice bowl").selectOption("Ginger tofu");
    await choose.getByLabel("Extra lime").check();
    await choose.getByRole("button").click();
    await b.locator("#table").getByText("Ginger tofu + lime", { exact: true }).waitFor();
    await b.waitForFunction(() => !instafyBind.active().length);
    assert.equal(await choose.getAttribute("aria-busy"), "true");
    assert.equal(await choose.getByRole("button").isDisabled(), true);
    resume();
    await choose.getByText("Seat 1 saved").waitFor();
    await a.locator("#table").getByText("Ginger tofu + lime", { exact: true }).waitFor();
    assert.equal(await choose.getAttribute("aria-busy"), null);
    assert.equal(await choose.getByRole("button").isDisabled(), false);
    assert.equal(site.jobs.list().length, 1, "catch-up never repeats the submission");
    assert.deepEqual(scripts.sort(), ["/__bind/client.js", "/__bind/forms.mjs"]);
    assert.equal(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // Handwritten controls and a named submit button use exactly the same schema.
    await b.evaluate(async () => {
      const form = document.createElement("form");
      form.id = "miso";
      form.dataset.instafyAction = "choose";
      form.innerHTML = '<input name="seat" value="2"><button name="bowl" value="Miso mushroom">Choose miso</button>';
      document.body.append(form);
      form.insertAdjacentHTML("afterend", '<label>Side of lime<input form="miso" type="checkbox" name="lime"></label>');
      await instafyBind.forms(form);
      await instafyBind.forms(form);
    });
    const unchecked = b.waitForRequest("**/__bind/intent");
    await b.getByText("Choose miso").click();
    assert.equal((await unchecked).postDataJSON().params.lime, false, "an associated checkbox sends its unchecked state");
    await a.locator("#table").getByText("Miso mushroom", { exact: true }).waitFor();
    assert.equal(site.jobs.list().length, 2);

    await a.evaluate(() => instafyBind.intent("choose", { seat: 3, bowl: "Sesame chicken" }));
    await b.locator("#table").getByText("Sesame chicken", { exact: true }).waitFor();
    await b.locator("[name=seat]:not(select)").fill("8");
    await b.getByText("Choose miso").click();
    await b.locator("form").last().getByRole("status").filter({ hasText: /seat/i }).waitFor();
    assert.equal(site.jobs.list().length, 3, "the server rejected a seat outside the enum");
    assert.equal(new URL(b.url()).search, "");

    await b.locator("#miso [name=seat]").fill("2");
    await b.getByLabel("Side of lime").press("Space");
    await b.getByText("Choose miso").press("Enter");
    await a.locator("#table").getByText("Miso mushroom + lime", { exact: true }).waitFor();

    const review = a.locator('[data-instafy-action="review"]');
    await review.getByRole("button").click();
    await review.getByText("Waiting for confirmation…").waitFor();
    assert.equal(await a.evaluate(async () => (await fetch("/__bind/confirm", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job: "all" }),
    })).status), 401, "a viewer may not approve the job");
    await confirm(false);
    await review.getByText("Declined by the site owner").waitFor();
    assert.equal(await b.locator("#approved").textContent(), "");

    await review.getByRole("button").click();
    await review.getByText("Waiting for confirmation…").waitFor();
    await b.evaluate(() => instafyBind.intent("choose", { seat: 1, bowl: "Skip lunch" }));
    await a.locator("#table").getByText("Skip lunch", { exact: true }).waitFor();
    await confirm(true);
    await b.locator("#approved").filter({ hasText: "Ginger tofu + lime" }).waitFor();
    await b.reload();
    await b.locator("#approved").filter({ hasText: "Ginger tofu + lime" }).waitFor();
    await b.locator("#table").getByText("Skip lunch", { exact: true }).waitFor();

    // Mix generated fields with an edited input, a named button and a custom live region.
    await a.evaluate(async () => {
      const area = document.createElement("section");
      area.innerHTML = `
        <form id="quick" method="dialog" data-instafy-action="choose">
          <div data-instafy-field="seat"></div>
          <div data-instafy-field="lime"><input name="lime" type="hidden" value="true"></div>
          <div data-instafy-field="bowl"></div>
          <button name="bowl" value="Ginger tofu">Choose tofu</button>
          <output data-instafy-status>Choose a seat</output>
        </form>
        <form id="draft" method="dialog" data-instafy-action="review">
          <div data-instafy-field="order"></div><button>Send draft</button><output data-instafy-status></output>
        </form>
        <form id="invalid" method="dialog" data-instafy-action="review">
          <div data-instafy-field="unknown"></div><button>Send draft</button>
        </form>`;
      document.querySelector("main").append(area);
      await instafyBind.forms(area);
    });
    const invalid = a.locator("#invalid");
    assert.match(await invalid.getByRole("status").textContent(), /unknown/);
    assert.equal(await invalid.evaluate(form => {
      let sent = false;
      const off = instafyBind.on("intent", () => { sent = true; });
      form.requestSubmit();
      off();
      return sent;
    }), false);
    const quick = a.locator("#quick");
    const seat = quick.getByRole("combobox", { name: "Seat" });
    assert.equal(await quick.locator("select").count(), 1);
    assert.equal(await quick.locator("input").count(), 1);
    assert.equal(await quick.getByRole("status").textContent(), "Choose a seat");
    await quick.getByRole("button").press("Enter");
    assert.equal(await seat.evaluate(el => el.validity.valueMissing && document.activeElement === el), true);
    await seat.selectOption("4");
    await quick.evaluate(form => instafyBind.forms(form));
    await quick.getByRole("button").press("Enter");
    await quick.getByText("Seat 4 saved").waitFor();
    assert.equal(await seat.inputValue(), "4");
    await b.locator("#table li").last().getByText("Ginger tofu + lime").waitFor();

    // A rejected value and a declined job both keep the draft editable.
    const draft = a.locator("#draft");
    const order = draft.getByRole("textbox", { name: "order" });
    assert.equal(await order.evaluate(el => el.maxLength), 200);
    await order.fill("?");
    await order.press("Enter");
    await draft.getByRole("status").filter({ hasText: /order/i }).waitFor();
    assert.equal(await order.inputValue(), "?");
    await order.fill("Soup");
    await order.press("Enter");
    await draft.getByText("Waiting for confirmation…").waitFor();
    assert.equal(await draft.getAttribute("aria-busy"), "true");
    await draft.evaluate(form => instafyBind.forms(form));
    await confirm(false);
    await draft.getByText("Declined by the site owner").waitFor();
    assert.equal(await order.inputValue(), "Soup");
    assert.equal(await draft.getAttribute("aria-busy"), null);
    await order.press("Enter");
    await draft.getByText("Waiting for confirmation…").waitFor();
    await confirm(true);
    await draft.getByText("Sample approved. Nothing was ordered.").waitFor();
    assert.equal(await order.inputValue(), "Soup");
    await b.locator("#approved").filter({ hasText: "Soup" }).waitFor();

    // A failed optional download reports the problem and never navigates
    // with an order in the URL or starts a permission request.
    await a.route("**/__bind/*.mjs", route => route.abort());
    let snapshots = 0;
    await a.route("**/__bind/records", route => ++snapshots === 1 ? route.fulfill({ status: 503 }) : route.continue());
    const failed = a.waitForResponse("**/__bind/records");
    await a.reload();
    assert.equal((await failed).status(), 503);
    await choose.getByRole("alert").waitFor();
    assert.equal(await choose.evaluate(form => form.inert), false);
    await review.evaluate(form => form.requestSubmit());
    assert.equal(new URL(a.url()).search, "");
    assert.deepEqual(await a.evaluate(async () => {
      try { await instafyBind.location(); } catch (e) { return [e.name, e.code]; }
    }), ["LocationError", "unavailable"]);
    await a.unroute("**/__bind/*.mjs");
    await a.evaluate(() => instafyBind.forms());
    assert.equal(await choose.getByRole("alert").count(), 0);
    await choose.getByLabel("Seat").selectOption("2");
    assert.equal(await a.evaluate(() => instafyBind.refresh()), true);
    await a.locator("#approved").filter({ hasText: "Soup" }).waitFor();
    assert.equal(await a.evaluate(() => instafyBind.refresh({ ifNeeded: true })), true);
    assert.equal(snapshots, 2, "one retry and no extra successful read");
    assert.deepEqual(errors, []);
  } finally {
    resume();
    await Promise.all([a.close(), b.close()]);
    await binder.close();
    cleanup(root);
  }
}
