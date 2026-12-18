// Give participants only the prompt and the corresponding source texts. Keep
// this module, the second revision and the answer key out of their workspaces.
export const changedSource = "transit.csv";
const transit = coastDays => `lane,transit_days
Coast,${coastDays}
Lake,4
Rail,3
`;

export const sources = Object.freeze({
  "purchasing.txt": `We need 1,200 display trays from one supplier. Choose the lowest total cost
among bids arriving within 12 days with at most 1% defective units.

Count calendar days from order to arrival. Production, packing and transit
run in sequence. Total cost in USD includes goods, freight and a carrying
charge of $60 per day for the whole order from order to arrival.

Use the combined defect rate across all production lots for each supplier.
Exclude pilot lots. One basis point is 0.01%.
`,
  "offers.csv": `supplier,units_per_pack,usd_per_pack
Aster,40,320
Birch,1,8.35
Cedar,100,750
`,
  "amendment.txt": `Aster's signed amendment replaces its original price for orders
of 30 packs or more. Apply $315 to every pack in a qualifying order.
`,
  "dispatch.csv": `supplier,production_days,packing_days,lane
Aster,2,1,Coast
Birch,4,2,Lake
Cedar,5,1,Rail
`,
  "freight.txt": `Pay per started load. The Coast carrier takes 500 trays per load
at $150, Lake takes 400 at $90 and Rail takes 1,200 at $375.
`,
  [changedSource]: transit(5),
  "inspections.csv": `supplier,lot,inspected,defective
Aster,production,1200,8
Birch,production,1000,2
Cedar,production,500,0
Aster,pilot,100,8
Birch,production,500,10
Cedar,production,1000,18
Aster,production,800,12
`,
});

export const updatedSources = Object.freeze({ ...sources, [changedSource]: transit(14) });

const format = `Return just one JSON object for our tracker. Use winner for the chosen supplier's name
and Aster, Birch and Cedar as keys for the three bids. For each bid give days (order to arrival),
usd (total cost), defectBps (defect rate in basis points) as numbers and eligible as a boolean.`;

export const prompt = `Which supplier should we book for the launch? Check every bid against our
purchasing rules using only the supplied documents. Don't place an order.
${format}`;

export const updatePrompt = `The carrier corrected transit.csv. It replaces the previous schedule.
Everything else stands. Please update the decision and all affected figures.
${format}`;

function parseAnswer(answer) {
  if (typeof answer !== "string") return answer;
  const text = answer.trim();
  const fenced = text.match(/^```(?:json)?([\s\S]*)```$/i);
  try {
    return JSON.parse(fenced?.[1] ?? text);
  } catch {
    return null;
  }
}

// Score the 13 requested facts. Execution traces must separately establish
// whether a team actually shared work or reused any previous findings.
export function score(answer, { updated = false } = {}) {
  const result = parseAnswer(answer);
  const bids = {
    Aster: updated
      ? { days: 17, usd: 10920, defectBps: 100, eligible: false }
      : { days: 8, usd: 10380, defectBps: 100, eligible: true },
    Birch: { days: 10, usd: 10890, defectBps: 80, eligible: true },
    Cedar: { days: 9, usd: 9915, defectBps: 120, eligible: false },
  };
  const checks = { winner: result?.winner === (updated ? "Birch" : "Aster") };
  for (const [supplier, bid] of Object.entries(bids)) {
    for (const [field, value] of Object.entries(bid)) {
      checks[`${supplier}.${field}`] = result?.[supplier]?.[field] === value;
    }
  }
  const failures = Object.keys(checks).filter(key => !checks[key]);
  const total = Object.keys(checks).length;
  return { passed: failures.length === 0, earned: total - failures.length, total, failures };
}
