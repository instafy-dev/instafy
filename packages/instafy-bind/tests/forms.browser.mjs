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
  try {
    await Promise.all([a.goto(binder.shareUrl(site)), b.goto(binder.shareUrl(site))]);
    const choose = a.locator('[data-instafy-action="choose"]');
    await choose.getByLabel("Seat").selectOption("1");
    await choose.getByLabel("Rice bowl").selectOption("Ginger tofu");
    await choose.getByLabel("Extra lime").check();
    await choose.getByRole("button").click();
    await b.locator("#table").getByText("Ginger tofu + lime", { exact: true }).waitFor();
    await choose.getByText("Seat 1 saved").waitFor();
    assert.deepEqual(scripts.sort(), ["/__bind/client.js", "/__bind/forms.mjs"]);
    assert.equal(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // Handwritten controls and a named submit button use exactly the same schema.
    await b.evaluate(async () => {
      const form = document.createElement("form");
      form.dataset.instafyAction = "choose";
      form.innerHTML = '<input name="seat" value="2"><button name="bowl" value="Miso mushroom">Choose miso</button>';
      document.body.append(form);
      await instafyBind.forms(form);
      await instafyBind.forms(form);
    });
    await b.getByText("Choose miso").click();
    await a.locator("#table").getByText("Miso mushroom", { exact: true }).waitFor();
    assert.equal(site.jobs.list().length, 2);

    await a.evaluate(() => instafyBind.intent("choose", { seat: 3, bowl: "Sesame chicken" }));
    await b.locator("#table").getByText("Sesame chicken", { exact: true }).waitFor();
    await b.locator("[name=seat]:not(select)").fill("8");
    await b.getByText("Choose miso").click();
    await b.locator("form").last().getByRole("status").filter({ hasText: /seat/i }).waitFor();
    assert.equal(site.jobs.list().length, 3, "the server rejected a seat outside the enum");
    assert.equal(new URL(b.url()).search, "");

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
    // A failed optional download reports the problem and never navigates
    // with an order in the URL or starts a permission request.
    await a.route("**/__bind/*.mjs", route => route.abort());
    await a.reload();
    await choose.getByRole("alert").waitFor();
    assert.equal(await choose.evaluate(form => form.inert), false);
    await review.evaluate(form => form.requestSubmit());
    assert.equal(new URL(a.url()).search, "");
    assert.deepEqual(await a.evaluate(async () => {
      try { await instafyBind.location(); } catch (e) { return [e.name, e.code]; }
    }), ["LocationError", "unavailable"]);
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all([a.close(), b.close()]);
    await binder.close();
    cleanup(root);
  }
}
