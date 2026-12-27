// SPDX-License-Identifier: AGPL-3.0-only
// This fixture has no provider, account or payment. The owner approves a
// snapshot, so a later edit cannot change the contents of their approval.
const kit = await import(process.env.BIND_KIT);
const { intent } = await kit.readInput();
const { seat, bowl, lime, order } = intent.params;
const review = intent.name === "review";
const ref = review ? "menu:approved" : "seat:" + seat;
kit.progress(1, 1, "Updating the shared list");
kit.records([{
  type: "claim", cid: kit.rid("clm", ref, "lunch", "menu"), ref, attr: "lunch",
  label: review ? "Approved sample" : "Seat " + seat,
  value: review ? order : bowl + (lime && bowl !== "Skip lunch" ? " + lime" : ""),
  status: "ok", basis: "user_note", confidence: "high",
  prov: { source: "menu", lane: "local", observed_at: new Date().toISOString(), ttl_s: 86400 }
}]);
kit.done(review ? "Sample approved. Nothing was ordered." : "Seat " + seat + " saved");
