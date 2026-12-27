// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import fs from "node:fs";
import { cleanup, makeSite, startBinder } from "./helpers.mjs";

// Exercise the two custom JS examples without running the store lookup.
// The owner declines each request while it is still waiting for approval.
export async function testExampleViews(browser) {
  for (const name of ["hello", "shoes"]) {
    const root = makeSite({});
    fs.cpSync(new URL("../examples/" + name + "/", import.meta.url), root, { recursive: true });
    const binder = await startBinder(root, { confirm: true });
    const site = binder.sites[0];
    const a = await browser.newPage();
    const b = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    try {
      await Promise.all([a, b].map(async page => {
        page.setDefaultTimeout(7500);
        page.on("pageerror", e => errors.push(e.message));
        page.on("request", req => {
          if (new URL(req.url()).pathname.endsWith("/__bind/jobs")) errors.push("unnecessary job lookup");
        });
        await page.goto(binder.shareUrl(site));
        await page.locator("#conn[data-state=live]").waitFor();
      }));
      if (name === "hello") {
        await a.locator("#name").fill("Kim");
        await a.locator("#go").click();
      } else {
        await a.locator('[data-cell="price"] button').first().click();
      }
      const placeholder = name === "hello" ? ".skeleton" : ".skel";
      const cancel = name === "hello" ? "#cancel" : '[title="Cancel this check"]';
      await b.locator(placeholder).first().waitFor();
      assert.equal(await a.locator(cancel).first().isVisible(), true);
      assert.equal(await b.locator(cancel).first().isVisible(), false);
      const [job] = site.jobs.pendingConfirmations();
      assert.ok(job);
      site.jobs.confirm(job.id, false);
      await b.locator(placeholder).first().waitFor({ state: "hidden" });
      await a.locator(placeholder).first().waitFor({ state: "hidden" });
      assert.deepEqual(errors, []);
    } finally {
      await Promise.all([a.close(), b.close()]);
      await binder.close();
      cleanup(root);
    }
  }
}
