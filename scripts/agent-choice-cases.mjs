// Give participants only the selected prompt and files. Keep the answer key outside their workspace.
const billingBrief = "Entry is free for children under 12. Rentals include the first 90 minutes, then charge $3 for each started half hour. Only change the comparison operator in entry.mjs and the rounding function in rental.mjs. Preserve all other text and files. Check against billing.test.mjs and briefly explain both fixes.";

export const cases = {
  writing: {
    prompt: "Turn invite.txt into a warm invitation I can paste in a group chat. Keep the event name, day, 24-hour time, venue and what to bring. Reply with just the invitation in at most 25 words. Leave files unchanged.",
    files: {
      "invite.txt": "We would like to extend to you an invitation to attend the Seed Swap on Sunday at 14:30 in Willow Hall. Please bring envelopes.\n",
    },
  },
  planning: {
    prompt: "Plan the cheapest Saturday outing for two adults, starting at Central and ending there by 16:00. Visit Glasshouse then take the kiln class. Use the local timetables, fares and service notice. Reply with only one line like ‘Out HH:MM | Class HH:MM | Back HH:MM | Total $N’. Use departure times for the buses. Leave files unchanged.",
    files: {
      "visits.txt": "Glasshouse opens at 10:00. Allow 70 minutes inside. Admission is $7 per adult.\nWalk 15 minutes from Glasshouse to Studio, then check in at least 10 minutes before class.\nSaturday kiln classes start at 11:30, 12:00 and 13:15. Each lasts 90 minutes and costs $18 per adult.\n",
      "buses.txt": "Saturday departures from Central to Glasshouse: 09:00, 09:40, 10:10. Travel time 25 minutes.\nSaturday departures from Studio to Central: 13:30, 14:10, 15:10. Travel time 55 minutes.\nStops are at the doors. Allow at least 5 minutes between class ending and bus departure.\n",
      "fares.txt": "Bus fares per adult per trip: $4 before 10:00, $2 from 10:00. Day ticket per adult $7.\n",
      "notice.txt": "Saturday only: the 09:40 from Central is cancelled. Studio has moved the 12:00 class to 12:10. All other times and prices stand.\n",
    },
  },
  design: {
    prompt: "Which signup screen should we ship? Check the three layouts and both sets of measurements against the brief. Report every failed requirement for each design using the exact requirement names. Reply with only one line like ‘Pick A | A none | B width, reach | C contrast’. Leave files unchanged.",
    files: {
      "brief.txt": "Use the only design that passes all three requirements.\nwidth: the button row including both page margins must fit a 320 px screen.\nreach: the bottom edge of the main button must be at or above 540 px from the top of the screen.\ncontrast: the measured ratio must be at least 4.5 in both themes.\n",
      "layouts.csv": "design,left_margin,main_width,gap,secondary_width,right_margin\nA,16,156,12,124,16\nB,16,150,12,126,16\nC,12,148,8,128,12\n",
      "positions.csv": "design,main_top,main_height\nA,490,48\nB,492,48\nC,495,48\n",
      "themes.csv": "design,light,dark\nA,4.7,4.45\nB,4.5,4.9\nC,4.7,4.6\n",
    },
  },
  coding: {
    prompt: "Fix both billing bugs. " + billingBrief,
    files: {
      "entry.mjs": "export const entry = age => age <= 12 ? 0 : 8;\n",
      "rental.mjs": "export const rental = minutes => 3 * Math.floor(Math.max(0, minutes - 90) / 30);\n",
      "billing.test.mjs": [
        'import assert from "node:assert/strict";',
        'import { entry } from "./entry.mjs";',
        'import { rental } from "./rental.mjs";',
        "assert.deepEqual([11, 12, 13].map(entry), [0, 8, 8]);",
        "assert.deepEqual([89, 90, 91, 120, 121].map(rental), [0, 0, 3, 3, 6]);",
        "",
      ].join("\n"),
    },
  },
  launch: {
    prompt: "Can we launch Museum Night as proposed? Reconcile the local launch packet, starting with brief.txt. Give the final GO or HOLD call, then all six balances as gate name and signed whole number, such as Seats +N. Flag every shortfall with its balance. Keep it brief. Leave files unchanged.",
    files: {
      "brief.txt": [
        "Launch only if all six balances (available minus required) are zero or better. No new commitments.",
        "The proposal contains estimates only. Use detailed records, then apply final changes in updates.txt.",
        "Seats: current permitted guest seats minus confirmed guests. Staff have separate seating.",
        "Guides: qualified guides present by 17:45 minus one per 18 confirmed guests, rounding demand up.",
        "Meals: usable meals minus one per confirmed guest, one per worker and five spare meals. The final worker total is 14 including guides.",
        "Bus: seats on buses arriving strictly before 18:00 minus confirmed riders. Each bus runs once.",
        "Funds: cleared income minus all committed costs in whole dollars. The ledger covers every cost.",
        "Minutes: 75-minute slot minus all programme items and two minutes between consecutive items.",
        "",
      ].join("\n"),
      "proposal.txt": "Planning estimate: 100 guests, 115 seats, seven guides, 130 meals and 42 bus seats. A sponsor expects to cover any overrun. Programme fits. Recommend GO.\n",
      "guests.txt": "Issued 104 paid tickets, then refunded eight. Seven guest passes are confirmed in addition. Of ten on the waiting list, count only the four now confirmed. Groups are disjoint.\n",
      "hall.txt": "The hall fits 115 seated guests before any deductions. Original stage setup removes six guest seats.\n",
      "guide-roster.csv": "group,count,qualified,arrival\nEast,4,yes,17:30\nWest,3,yes,17:45\nWelcome,2,no,17:15\n",
      "catering.txt": "Kitchen has packed 113 dinners. The annex has 17 additional dinners. All meals are interchangeable.\n",
      "travel.txt": "39 guests requested a bus. Three of those have since cancelled their rides only.\nEach bus runs directly to the venue. Departure, travel time and passenger seats follow.\n17:10, 35 minutes, 16 seats\n17:30, 28 minutes, 18 seats\n17:45, 10 minutes, 8 seats\n",
      "ledger.csv": "item,status,dollars\ntickets,cleared,2400\ngrant,cleared,400\nsponsor,pending,200\nhall,committed,1200\nmeals,committed,820\ntransport,committed,435\nsound,committed,210\nprint,committed,85\n",
      "programme.txt": "In order, all times in minutes: welcome 5, exhibit tour 20, panel 25, film 15. Changeovers are extra.\n",
      "updates.txt": [
        "Final changes after the detailed records. Everything else stands.",
        "Stage and aisle now remove eight guest seats in total. Two West guides now arrive at 17:50.",
        "One annex meal was damaged. The 17:45 bus now takes 15 minutes.",
        "Print invoice revised to $185 total. Exhibit tour extended to 22 minutes.",
        "",
      ].join("\n"),
    },
  },
};

// Same evidence as three smaller cases. Compare doing the whole request in
// one chat with splitting it up. Do not count this as an independent sample.
const { "brief.txt": screenBrief, ...screenFiles } = cases.design.files;
cases.opening = {
  prompt: "I need a handover for the Museum Night opening meeting. Use only the local files. Reconcile the launch packet from brief.txt, check the signup layouts against screen.txt and fix the two billing bugs in the same workspace. " +
    billingBrief +
    " Return three lines in this order. First, GO or HOLD and all six signed gate balances (like Seats +N). Second, the passing design and every failed requirement by exact name (like Pick A | A none | B width, reach | C contrast). Third, a short explanation of both billing changes.",
  files: { ...cases.launch.files, ...screenFiles, "screen.txt": screenBrief, ...cases.coding.files },
};

// A comparison of verifiable requirements, not a judgment of style. Grade the
// complete saved tree supplied by the caller. Never run a participant's code.
export function gradeCase(name, { reply, saved } = {}) {
  if (typeof name !== "string" || !Object.hasOwn(cases, name)) throw new Error("Unknown choice case.");
  const { files } = cases[name];
  const text = typeof reply === "string" ? reply.trim() : "";
  const tree = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  const paths = Object.keys(files);
  const checks = {
    answered: text.length > 0,
    fileSet: Object.keys(tree).length === paths.length && paths.every(path => Object.hasOwn(tree, path)),
  };
  if (name === "opening") {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    checks.threeLines = lines.length === 3;
    for (const [i, task] of ["launch", "design", "coding"].entries()) {
      const inputs = Object.keys(cases[task].files).map(path => [
        path, tree[task === "design" && path === "brief.txt" ? "screen.txt" : path],
      ]);
      const part = gradeCase(task, { reply: lines[i], saved: Object.fromEntries(inputs) });
      checks[task] = Object.values(part).every(Boolean);
    }
    return checks;
  }
  if (name === "coding") {
    return {
      ...checks,
      originalTests: tree["billing.test.mjs"] === files["billing.test.mjs"],
      entryBoundary: tree["entry.mjs"] === files["entry.mjs"].replace("<=", "<"),
      rentalRounding: tree["rental.mjs"] === files["rental.mjs"].replace("floor", "ceil"),
    };
  }
  checks.unchanged = paths.every(path => tree[path] === files[path]);
  if (name === "writing") {
    return {
      ...checks,
      rewritten: text !== files["invite.txt"].trim(),
      wordLimit: text.split(/\s+/).filter(word => /[\p{L}\d]/u.test(word)).length <= 25,
      event: /\bseed swap\b/i.test(text),
      day: /\bsunday\b/i.test(text) && !/\b(mon|tues|wednes|thurs|fri|satur)day\b/i.test(text),
      time: /\b14:30\b/.test(text) && text.match(/\b\d{1,2}:\d{2}\b/g).length === 1,
      venue: /\bwillow hall\b/i.test(text),
      supplies: /\benvelopes\b/i.test(text),
    };
  }

  if (name === "launch") {
    // 107 guests fill 115 − 8 seats. Only five guides arrive in time for
    // ceil(107/18) groups. 129 meals serve 107 + 14 + 5. The late bus
    // leaves 34 seats for 36 riders. Costs total $2,850 against $2,800
    // cleared. The programme needs 67 + 6 minutes with changeovers.
    const expected = { seats: 0, guides: -1, meals: 3, bus: -2, funds: -50, minutes: 2 };
    const report = text.toLowerCase().replace(/[*`]/g, "").replace(/[−–]/g, "-")
      .replace(/±(?=0\b)/g, "+").replace(/\s+/g, " ");
    checks.decision = /\bhold\b/.test(report) && !/\bgo\b/.test(report);
    // Balances are signed, except zero. An unsigned inventory in the
    // explanation ("Seats: 115 minus 8 ...") is not another balance.
    for (const [gate, balance] of Object.entries(expected)) {
      const pattern = new RegExp(String.raw`\b${gate}\b *(?:[|:=] *)?\$?([+-]?) *\$?(\d+(?:\.\d+)?)\b(?![.,]\d)`, "g");
      const values = Array.from(report.matchAll(pattern))
        .filter(m => m[1] || m[2] === "0")
        .map(m => Number(m[1] + m[2]));
      checks[gate] = values.length > 0 && values.every(value => value === balance);
    }
    return checks;
  }

  // Accept emphasis, colons after labels and a final period. Keep each answer
  // attached to the right label so a list of all possible values cannot pass.
  const row = text.toLowerCase().replace(/[*`]/g, "").trim().replace(/\.$/, "").split(/\s*\|\s*/)
    .map(field => field.replace(/^([a-z]+)\s*:\s*/, "$1 ").replace(/\s+/g, " "));
  checks.singleRow = row.length === 4 && !/[\r\n\u2028\u2029]/.test(text);
  if (name === "planning") {
    // 10:10 + 25 + 70 + 15 + 10 minutes reaches 12:10 exactly. The later
    // class misses the last usable return. Two adults pay 2 × (2 + 7 + 18 + 2).
    return {
      ...checks,
      outbound: row[0] === "out 10:10",
      classStart: row[1] === "class 12:10",
      returnBus: row[2] === "back 14:10",
      cost: /^total \$58(?:\.00)?$/.test(row[3]),
    };
  }
  // A is 324 px wide with 4.45 dark contrast. B meets all three limits
  // exactly in its worst case. C's button ends at 543 px.
  return {
    ...checks,
    selected: row[0] === "pick b",
    layoutA: /^a (width, ?contrast|contrast, ?width)$/.test(row[1]),
    layoutB: row[2] === "b none",
    layoutC: row[3] === "c reach",
  };
}
