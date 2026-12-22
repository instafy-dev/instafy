// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { formParams } from "../client/forms.mjs";
import { checkBound } from "../src/bound.mjs";

const params = {
  type: "object",
  properties: {
    count: { type: "integer" },
    total: { type: "number" },
    message: { type: "string" },
    gift: { type: "boolean" },
    currency: { type: "string", const: "EUR" },
  },
};

test("only declared fields cross the form boundary with their original scalar types", () => {
  const data = new FormData();
  data.set("count", "0");
  data.set("total", "10.75");
  data.set("currency", "NOK");
  data.set("message", "");
  data.set("irrelevant", "ignore");
  const checks = new Set(["gift"]);
  assert.deepEqual({ ...formParams(params, data, checks) }, { count: 0, total: 10.75, gift: false, currency: "EUR" });
  assert.equal(formParams(params, data, new Set()).gift, undefined);
  data.set("gift", "on");
  assert.equal(formParams(params, data, checks).gift, true);
  data.set("gift", "false");
  assert.equal(formParams(params, data, new Set()).gift, false);
});

test("ambiguous values are not silently converted", () => {
  const data = new FormData();
  data.set("total", "Infinity");
  assert.throws(() => formParams(params, data, new Set()), /number/);
  data.set("total", "10");
  data.append("total", "11");
  assert.throws(() => formParams(params, data, new Set()), /complex/);
  data.delete("total");
  data.set("gift", "yes");
  assert.throws(() => formParams(params, data, new Set()), /true or false/);
});

test("an action cannot promise to hide its public record reference", () => {
  const check = { label: "Check", params, handler: "handlers/check.mjs", private_params: ["ref"] };
  const manifest = { version: 1, title: "Test", intents: { check } };
  assert.match(checkBound(manifest)[0].message, /ref is public/);
  check.private_params = ["message"];
  assert.deepEqual(checkBound(manifest), []);
});
