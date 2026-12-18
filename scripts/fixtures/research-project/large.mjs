// Synthetic records. Give each participant only the question and sources.
// The solutions are for local regression tests and must stay outside the study.
function fixture(id, question, sources, solution) {
  const facts = Object.entries(solution).flatMap(([group, fields]) =>
    Object.entries(fields).map(([field, value]) => ({ group, field, value })));
  function score(answer) {
    if (typeof answer === "string") {
      const text = answer.trim();
      const fenced = text.match(/^```(?:json)?([\s\S]*)```$/i);
      try { answer = JSON.parse(fenced?.[1] ?? text); } catch { answer = null; }
    }
    const failures = facts.filter(({ group, field, value }) => answer?.[group]?.[field] !== value)
      .map(({ group, field }) => group + "." + field);
    const total = facts.length;
    return { passed: failures.length === 0, earned: total - failures.length, total, failures };
  }
  return { id, question, sources, solution, score };
}

const arts = fixture("arts-closeout", `Can you reconcile the June closeout for the arts trust?
Use the signed terms, ledgers and corrections in the packet. I need the numbers
for our register before I approve anything. Return only a JSON object with
studio, radio, archive, tours and market as keys. For each program report
rider, rows, units, largestId, largestSite, gross, due and action exactly as
defined in closeout.txt. Use integer counts and whole dollars. Keep the spelling
and capitalization from the records. Don't initiate payments.`, {
  "closeout.txt": `Northbank Arts Trust, June closeout

These are separate contracts. Reconcile only the records for June, including
June 1 and June 30. The month is the first component in every MM-DD date.
Include only rows marked signed after applying the closing notices. The
notices override the original ledgers and terms only where stated. Ignore
pending requests, unsigned estimates and any superseded instructions.

Enter the code of the effective signed closing notice under rider. Report
the number of qualifying ledger lines under rows. Units means the sum of
the eligible units defined in that contract. For largestId and largestSite
copy the ID and site of the qualifying row contributing the most units
after corrections and limits. Break ties by the lowest numeric ID suffix.

Gross is the program fee before the contract ceiling, advance or minimum.
Calculate it even for a shortfall. Due is capped gross less the advance,
with a floor of zero. If units fall short of the contract minimum, withhold
the entire payment and report due as zero.

Use the following action codes in order of precedence.
HOLD if below minimum
SETTLED if the minimum is met and nothing remains due
CAP if money remains due and gross exceeds the ceiling
PAY in every other case

The review is by program. An unused ceiling or advance cannot be transferred.
All prices are in US dollars. Service dates determine the month, irrespective
of when a correction was received.
`,
  "studio-terms.txt": `Clay studio bursary, original agreement

Fund public sessions lasting at least 90 minutes. Staff training and private
bookings use different budgets. The door counter covers everyone in the
room. Take out instructors and observers. Those two categories do not overlap.
Each remaining visit counts as one unit. Count visits on different days even
when the same artist returns. The equipment allows at most 24 funded visits
per session. Apply that limit before summing visits, regardless of demand.

The fee is $18 per unit plus $25 per qualifying session for cleanup. The
minimum is 135 visits. The ceiling is $2,600. We released $850 at signing.
The cleanup fee counts against the ceiling. Each ledger record is a separate
session, even if the room hosted more than one group on the same day.
`,
  "studio.csv": `id,date,site,booking,minutes,door,instructors,observers,status
S01,05-31,Hill Kiln,public,100,29,2,1,signed
S02,06-02,Canal Room,public,90,23,2,1,signed
S03,06-03,East Loft,training,120,14,2,0,signed
S04,06-06,Hill Kiln,public,95,20,1,1,signed
S05,06-09,Beech Hall,public,85,27,2,1,signed
S06,06-11,North Yard,public,110,29,2,0,signed
S07,06-14,Canal Room,public,95,23,1,2,draft
S08,06-16,East Loft,public,120,31,2,2,signed
S09,06-19,Hill Kiln,private,95,19,1,1,signed
S10,06-22,Beech Hall,public,100,17,1,0,signed
S11,06-24,East Loft,public,80,25,2,0,signed
S12,06-26,North Yard,public,90,22,2,2,signed
S13,06-30,Canal Room,public,105,24,1,1,signed
S14,07-01,Canal Room,public,105,20,1,1,signed
`,
  "studio-notice.txt": `June register, signed rider CL-62B

The sign-in tablet lost the last five minutes of S05. Its verified duration
is 90 minutes. S06 included a visiting group and the corrected observer count
is seven in total. S07 now has both signatures and is signed. S12 was a
private booking that used the public-session code in error.

The earlier working copy CL-62A proposed doubling the cleanup allowance.
That proposal expired without a vote. The studio manager also asked about
funding sessions of 80 minutes or more next season. No duration change was
approved for this period.
`,
  "radio-terms.txt": `Neighbourhood radio commission

Count one unit per minute of original editorial material broadcast on a
station's premiere. Subtract advertising and music from the total slot
length. Both are measured in minutes and the intervals are disjoint.
Exclude the whole broadcast if fewer than 20 editorial minutes remain.
Repeats earn no fee even if another station carried the premiere.

Pay $12 per eligible editorial minute. Pay one additional $45 translation
fee for each qualifying premiere with language marked bilingual. The
translation fee never changes the minutes. The commission requires at
least 205 editorial minutes. The total fee ceiling is $3,400 and the
advance was $1,100. No other expense claims belong in this reconciliation.
`,
  "radio.csv": `id,date,site,airing,slot,ads,music,language,status
R01,06-01,River FM,premiere,45,4,8,bilingual,signed
R02,06-03,Radio Two,premiere,30,3,7,single,signed
R03,06-05,Elm AM,repeat,60,4,6,bilingual,signed
R04,06-06,Elm AM,premiere,35,3,14,bilingual,signed
R05,06-08,Port Signal,premiere,50,5,10,single,signed
R06,06-10,Radio Two,premiere,45,4,4,bilingual,draft
R07,06-12,County FM,premiere,60,6,9,bilingual,signed
R08,06-15,Port Signal,premiere,30,3,7,single,signed
R09,06-17,River FM,premiere,50,7,9,single,signed
R10,06-20,Radio Two,premiere,40,2,7,bilingual,signed
R11,06-23,Elm AM,premiere,55,5,8,bilingual,signed
R12,06-27,County FM,repeat,30,3,4,single,signed
R13,06-29,Radio Two,premiere,40,3,14,single,draft
R14,07-02,River FM,premiere,45,3,9,single,signed
`,
  "radio-notice.txt": `Programming desk, signed schedule rider FM-417

R07 was a repeat of a May show. The station signed for carriage only.
R08 lost one extra minute to advertising. Use four minutes of ads in total.
R11's music clearance sheet counts 18 minutes of music, replacing eight.
The translation receipt for R09 came in on time. Mark the show bilingual.
R13 stays in draft while we locate the premiere recording.

The board extended the minimum from 205 minutes to 210 in this rider.
An earlier proposal FM-416 would have waived the minimum for all stations.
Keep that unsigned proposal out of the closeout.
`,
  "archive-terms.txt": `Town photograph archive, digitisation schedule

Only public and licensed batches can enter the online catalogue. Quarantined
batches await clearance. The count from the scanner includes duplicates
and blurred images, which the review desk logged separately without overlap.
Subtract both counts before calculating the accepted volume.

One complete group of 20 accepted images from the same batch is one unit.
Drop any remainder in that batch. The catalogue accepts at most ten units
from each batch. Omit a batch that contributes no full unit. A site may
submit several batches and unused images cannot carry between them.

Pay $44 per unit. The sponsor requires at least 45 units. The fee ceiling
is $2,900, with $1,500 already paid. Rights status affects eligibility only.
`,
  "archive.csv": `id,date,site,rights,scanned,duplicates,blurred,status
A01,05-31,Depot,public,240,15,4,signed
A02,06-01,West Library,licensed,166,5,1,signed
A03,06-02,Bridge House,public,218,14,5,signed
A04,06-04,Depot,quarantine,289,20,3,signed
A05,06-06,Post Office,public,146,4,2,signed
A06,06-08,Depot,public,123,3,2,signed
A07,06-12,Town Hall,licensed,209,8,1,signed
A08,06-14,West Library,public,24,2,3,signed
A09,06-16,Town Hall,public,173,10,3,draft
A10,06-18,Bridge House,licensed,174,3,6,signed
A11,06-22,Post Office,licensed,184,6,4,signed
A12,06-27,West Library,public,118,10,8,signed
A13,06-30,Depot,quarantine,277,3,4,signed
A14,07-01,Town Hall,licensed,210,10,0,signed
`,
  "archive-notice.txt": `Photographic collections, signed rider PH-09

The rights officer cleared A04 for publication under licence. Code the batch
licensed. A07 lost its permission and moves into quarantine. A10 has 23
duplicates in total after a second pass. A11 has no signed receipt and
must be treated as draft. The scanner operator marked A09 ready for review
but the signature is still missing.

Accounts matched a second advance of $1,000 to this program. This was in
addition to the sum in the original terms. A separate $300 payment in
the bank report belongs to a different project and has been moved out.
`,
  "tours-terms.txt": `Evening walks, guiding agreement

Qualifying walks start at or after 17:30, include at least eight paying
walkers and run to completion. The count of people arriving includes
complimentary guests. Subtract those guests to obtain paying walkers.
Route length determines the grant weight. Count two units per paying
walker on the ridge route and one on the harbour route. There is no
per-walk cap. Cancelled and curtailed walks are insured elsewhere.

The guide earns $7 per unit plus one $30 lantern allowance for each
qualifying walk starting at or after 19:00. Start times are local, on the
24-hour clock. The minimum is 125 units. The fee ceiling is $1,600 and
our advance was $450. Any lantern allowance is included in the ceiling.
`,
  "tours.csv": `id,date,site,route,start,arrived,complimentary,outcome,status
T01,06-01,Red Gate,ridge,17:15,24,2,complete,signed
T02,06-02,Pier Nine,harbour,17:30,18,3,complete,signed
T03,06-05,Oak Road,ridge,18:10,15,1,complete,signed
T04,06-07,Lime Quay,harbour,19:10,23,2,complete,signed
T05,06-10,Red Gate,ridge,19:00,11,3,complete,signed
T06,06-11,East Pier,harbour,18:20,29,2,curtailed,signed
T07,06-14,View Point,ridge,19:45,18,2,complete,draft
T08,06-15,Pier Nine,harbour,20:15,20,2,complete,signed
T09,06-19,Oak Road,ridge,18:00,17,4,complete,signed
T10,06-22,Red Gate,ridge,19:15,12,5,complete,signed
T11,06-24,East Pier,harbour,19:00,18,1,complete,signed
T12,06-26,View Point,ridge,18:35,16,1,complete,signed
T13,06-29,Pier Nine,harbour,19:20,20,4,complete,signed
T14,07-01,Red Gate,ridge,19:00,24,1,complete,signed
`,
  "tours-notice.txt": `Tour coordinator sign-off, rider WT-338

T02 started at 17:25 according to the final GPS log. T07 is now signed.
T09 returned early due to rain and should be marked curtailed. T10's
complimentary count was four, correcting the count of five. T12 left
from View Point but followed the harbour route. The T13 clipboard page
belongs to July 2 rather than June 29.

An unaccepted rate card under WT-330 lists a $40 lantern allowance.
The signed amount remains $30. A two-minute courtesy buffer sometimes
applies to tickets. It does not apply to the grant start times.
`,
  "market-terms.txt": `Independent maker market, stall support

Count only maker stalls at an open market. Scout and sponsor stalls do
not qualify. For each qualifying line, subtract refunds from paid stall
hours. One unit equals a full four hours remaining on a line, with no
rollover. Omit zero-unit lines. Apply the 12-unit daily venue limit to
each line. Each site has only one maker record per date.

Pay $36 per unit plus $20 toward setup for each qualifying site-date
with at least eight units after the limit. The minimum is 50 units. The
ceiling is $3,000. Accounts sent $700 in advance. The extra setup grant
is included in the ceiling and has no separate minimum.
`,
  "market.csv": `id,date,site,stall,paid_hours,refund_hours,market,status
M01,06-01,Maple Row,maker,49,2,open,signed
M02,06-03,Old Bank,sponsor,64,0,open,signed
M03,06-06,Pine Court,maker,34,2,open,signed
M04,06-07,Station,maker,45,7,open,signed
M05,06-08,Old Bank,maker,64,4,open,signed
M06,06-10,Quay,maker,43,5,closed,signed
M07,06-12,Maple Row,maker,33,1,open,draft
M08,06-13,Station,scout,40,0,open,signed
M09,06-15,Old Bank,maker,41,3,open,signed
M10,06-17,Quay,maker,53,4,open,signed
M11,06-20,Pine Court,maker,39,9,open,signed
M12,06-23,Maple Row,maker,12,9,open,signed
M13,06-25,Old Bank,maker,44,2,open,signed
M14,06-29,Station,maker,34,3,open,signed
M15,07-02,Quay,maker,50,2,open,signed
`,
  "market-notice.txt": `Vendor office, signed supplement MK-608

Refunds for M01 now total nine hours. M04 was reserved for sponsors.
M07 had its receipt signed on June 30. Include it as signed. The maker
trade at Quay on June 17 was recorded twice in the local archive. M10
is the single valid entry here. Leave it in place. M13 was cancelled and
the venue never opened, so mark the market closed.

The draft supplement MK-604 removed the setup grant. That draft was
withdrawn. The only approved change to the terms is a $2 increase
per unit, applicable to every June record in this program.
`,
}, {
  studio: { rider: "CL-62B", rows: 8, units: 164, largestId: "S05", largestSite: "Beech Hall", gross: 3152, due: 1750, action: "CAP" },
  radio: { rider: "FM-417", rows: 6, units: 185, largestId: "R05", largestSite: "Port Signal", gross: 2400, due: 0, action: "HOLD" },
  archive: { rider: "PH-09", rows: 7, units: 51, largestId: "A04", largestSite: "Depot", gross: 2244, due: 0, action: "SETTLED" },
  tours: { rider: "WT-338", rows: 8, units: 163, largestId: "T07", largestSite: "View Point", gross: 1321, due: 871, action: "PAY" },
  market: { rider: "MK-608", rows: 8, units: 73, largestId: "M05", largestSite: "Old Bank", gross: 2894, due: 2194, action: "PAY" },
});

// Hold the documents fixed while varying how much of the packet the question needs.
const lookup = fixture("lookup", `Can you check just archive batch A10 for me?
Which site supplied it, how many duplicates were confirmed on the second pass,
and how many units count after the correction? Include the signed rider code
and the filename that confirms the change. Return only JSON with a single A10
object containing site, duplicates, units, rider and source. Use numbers for
the two counts and copy the names and code exactly.`, arts.sources, {
  A10: { site: "Bridge House", duplicates: 23, units: 7, rider: "PH-09", source: "archive-notice.txt" },
});

const print = fixture("print-launch", `Can we run Saturday's print workshops at all three venues
without opening late or exceeding the available funding? Compare both supply offers,
check the last-minute changes and recommend what we should book. Use only these
records. Return the decision sheet as one JSON object with the exact groups and
fields in decision.txt. Don't book anything.`, {
  "decision.txt": `Saturday print workshops, decision sheet

We have to choose one supplier for the full order. Evaluate both offers to
completion, even if one runs late. Use the first qualifying transport service
for each offer. An offer qualifies for launch only if every venue is ready
by its opening and the entire event fits within confirmed funds. Choose the
lowest total spend that qualifies. If neither qualifies use NONE for chosen
and report site and balance for the cheaper offer. There are no ties.

Enter these seven objects at the top level. Use integer quantities, whole
dollars and signed whole minutes. Keep IDs and names exactly as recorded.

booking
code (signed attendance revision), elm, oak, pine (learner counts by site),
learners (combined), instructors, stewards (combined staffing by role)

packing
elm, oak, pine (kit counts by site), kits, batches, cartons, spaces, kg
(the last five are totals for the run)

stock
sheets, cards (full requirements), freeSheets, freeCards (usable stock)

common
meals (people eating), plant (plant meals needed before ordering packs),
mealCost, labour, fixed (other common costs), total (all common costs)

Sunrise and Quay
Use identical fields for both supplier objects. Report quote (offer code),
materials (amount due including supplier delivery), ready (all freight
ready at the studio in HH:MM), van (service ID), slack (smallest opening
margin across the three sites), spend (entire event cost including van).

decision
funds, chosen (Sunrise, Quay or NONE), site (venue name with smallest
margin on that choice), balance (funds less spend), action (BOOK or HOLD)
`,
  "registrations.csv": `group,site,programme,registered,cancelled,promoted,status
E1,Elm,print,24,3,2,confirmed
E2,Elm,print,28,4,0,confirmed
E3,Elm,print,16,2,2,confirmed
E4,Elm,print,10,1,0,held
E5,Elm,weaving,18,0,0,confirmed
O1,Oak,print,30,2,2,confirmed
O2,Oak,print,24,3,0,confirmed
O3,Oak,print,16,0,3,confirmed
O4,Oak,print,12,3,0,confirmed
O5,Oak,print,14,2,0,held
P1,Pine,print,26,4,0,confirmed
P2,Pine,print,32,1,2,confirmed
P3,Pine,print,18,3,3,confirmed
P4,Pine,print,12,1,0,confirmed
P5,Pine,weaving,22,1,1,confirmed
P6,Pine,print,12,0,0,held
`,
  "registrar.txt": `Attendance desk, signed revision RG-49

Use confirmed print bookings. Each line represents different people, even
when two groups attend together. Start with the number registered, subtract
cancellations and add the promotions from the waiting list. No other waiting
list places have been promised. All counts in registrations.csv refer to
learners only. Weaving has a separate event on Sunday.

The following changes supersede the export. Group E4 is now confirmed.
E3 has three promotions in total after one last offer was accepted. O4 has
withdrawn completely. P4 has two cancellations in total. The old worksheet
RG-47 showed P6 confirmed in error. Keep it on hold. Friday's walk-in
forecast has no effect on bookings, staffing or meals.
`,
  "staff.txt": `Staffing order approved for Saturday

Provide one instructor for each started group of twelve learners at each
venue. Pool the learners at the venue before dividing. Roster the three
venues separately because their classes overlap. Add two stewards at
each venue. Neither the stewards nor the instructors are in the learner
counts. All of these people will be present at lunch.

Pay $88 for each instructor and $45 for each steward, including travel.
All staff are paid at that rate regardless of venue or group size. The
press operator works at the studio and has a separate flat invoice.
Delivery drivers and the press operator do not join the lunch order or
attend a workshop. They need no supplies from the teaching budget.
`,
  "packing.txt": `Bill of materials and loading guide

Send a kit for every learner and every instructor. Stewards use the venue
supplies. Add a reserve equal to 5% of the learners at each site, rounded
up separately to a whole kit. Spare kits are complete and take exactly
the same materials, packing space and production time as the others.

The press makes at most 36 kits per batch. A venue has its own artwork
and cannot share a batch with another venue. Each kit needs six sheets
of paper and two backing cards. Allow an extra ten sheets for calibration
at the start of every batch, including a partial batch. There is no waste
allowance on cards.

Each carton holds up to 20 kits. Pack the finished kits by venue with
no mixing. Cartons can combine different batches for the same venue.
For transport, allow one space and 9 kg per carton even when only partly
filled. Add one reusable equipment case per venue at one space and 18 kg
each. Only the cartons and these cases travel on the van.
`,
  "inventory.csv": `lot,location,item,condition,count,pledged,damaged
J11,studio,sheets,dry,320,17,23
J12,store,sheets,dry,500,0,0
J13,studio,sheets,dry,180,20,0
J14,studio,cards,dry,270,40,10
J15,studio,sheets,damp,150,0,0
J16,studio,sheets,dry,200,18,12
J17,studio,cards,dry,110,10,0
J18,studio,cards,damp,85,0,0
J19,studio,sheets,dry,140,10,10
J20,studio,cards,dry,54,7,7
J21,studio,cards,dry,92,0,0
J22,store,cards,dry,200,20,0
J23,studio,envelopes,dry,144,3,6
J24,studio,sheets,damp,80,0,5
`,
  "stocktake.txt": `Friday stocktake, supervisor's handover

Only dry lots at the studio are usable. The remote store is closed on
Saturday. Pledged stock belongs to another event. Damaged stock is a
separate write-off. Both are included in count and must be deducted once.

The paper check found ten additional damaged sheets in J16 after the
inventory export. J21 was transferred to the store. A request to release
the pledge on J14 was turned down, so keep its full pledge aside.
The stockroom expects some damp paper to dry overnight. No further
inspection is scheduled before production, so exclude all damp lots.

Use available material before buying. Pay for full new packs even if
some stock remains. The opening stock has already been paid for and
creates no additional charge. Excess stock stays at the studio.
`,
  "offers.csv": `quote,supplier,service,arrival,sheets_per_pack,sheet_pack_usd,cards_per_pack,card_pack_usd,delivery_usd,status
SQ-81,Sunrise,standard,09:05,250,124,100,51,0,signed
SQ-84,Sunrise,early,08:05,250,148,100,58,43,signed
SQ-86,Sunrise,early,07:50,300,155,100,52,15,draft
QP-13,Quay,early,08:12,500,255,80,49,10,expired
QP-15,Quay,early,08:22,500,260,80,48,0,signed
QP-16,Quay,standard,09:00,500,242,80,47,0,signed
QP-19,Quay,early,08:10,500,248,80,49,0,draft
`,
  "purchasing.txt": `Purchasing desk, offers locked on Friday

Only a signed early service is under consideration. Standard deliveries
were shown for reference. Buy just enough full packs to cover each
shortfall across all three sites combined. Buy sheets and cards from
the same supplier. No pack can be divided for billing.

Sunrise has confirmed the volume price of $136 per pack of sheets on
orders for four or more such packs. When this applies it replaces the
base sheet price on every pack. Cards keep their quoted price. Sunrise
waives its delivery charge when the combined merchandise cost after
discount reaches $650. Quay has no discount or delivery adjustment.

Quay has moved the arrival time for QP-15 ten minutes later than shown
due to a bridge closure. The other services are unchanged. Treat the
resulting times as firm deliveries to the press room. No collection
or transfer time needs to be added to them.
`,
  "press.txt": `Saturday press room sequence

The operator arrives at 07:40. Start work once the operator and the
entire shipment are present. Receiving and inspection occupy the first
eight minutes. Allow a further twelve minutes for the press setup,
once for the whole order. Nothing can be printed from old stock before
the delivery passes inspection.

There is a single press. Every batch takes nine minutes including the
test sheets, even if the run is short. After all printing, one operator
checks the cartons in sequence for two minutes each. Equipment cases
are already sealed and need no further time. When the last check ends,
the whole consignment is ready at the loading bay.

All times are local on Saturday in 24-hour format. The operator invoice
includes all receiving and loading work. Extra waiting time is free.
`,
  "departures.csv": `service,departure,spaces,kg,elm_min,oak_min,pine_min,usd,status
V10,10:06,22,240,26,41,60,152,confirmed
V11,10:15,20,220,25,48,65,136,confirmed
V12,10:18,18,210,25,47,64,160,standby
V13,10:20,18,190,32,50,68,188,confirmed
V14,10:28,16,240,20,43,59,135,confirmed
V15,10:32,20,175,25,46,61,140,confirmed
V16,10:40,20,220,24,44,65,150,confirmed
V17,10:46,17,180,20,42,63,146,confirmed
V18,10:57,18,210,15,32,47,225,confirmed
V19,11:04,24,260,19,37,55,142,confirmed
`,
  "transport.txt": `Despatch office, final route card

Every event uses a single van for its entire load. Use only confirmed
services. Both the number of cargo spaces and the weight limit must
cover the shipment. Equality is allowed. A service requires the whole
load at the bay at least five minutes before departure.

For each supply offer select the earliest departure meeting all the
above conditions, even when a later one is cheaper. We cannot swap
service after checking the venue deadlines. Each fare is the total
charge covering all venues on that run. It is separate from the cost
of the supplier delivery to the press room.

Elapsed times in departures.csv are minutes from departure to arrival
at each venue. They already include preceding stops. A detour adds two
minutes to the arrival at Pine on V13 only. A provisional road notice
that would have affected V17 has been withdrawn.
`,
  "venues.csv": `site,programme,opening,setup_min,room
Elm,print,11:10,9,North Room
Oak,print,11:26,9,Garden Room
Pine,print,11:45,9,Workshop
Elm,weaving,11:00,15,Studio
Oak,weaving,11:45,20,Classroom
Pine,weaving,12:00,12,Workshop
`,
  "hosting.txt": `Public opening agreement

Each venue has people on site to unload and prepare the tables.
Setup starts as soon as the van arrives, lasts the full setup_min
in the venue list, and is separate from travel. The van may move on
immediately. There is no extra cost for the venue staff.

The margin is the number of minutes from completion of setup to the
advertised opening, negative when late. Reaching zero is acceptable.
Use the signed print schedule in venues.csv. A suggestion to push
Pine's opening back to noon has been declined. The weaving dates in
the same calendar have no effect on this decision.
`,
  "meal-requests.csv": `ticket,site,role,plant_requests,status
L10,Elm,learner,8,confirmed
L11,Elm,learner,4,confirmed
L12,Elm,instructor,1,confirmed
L13,Oak,learner,19,confirmed
L14,Oak,steward,1,confirmed
L15,Oak,learner,6,withdrawn
L16,Pine,learner,11,confirmed
L17,Pine,learner,5,confirmed
L18,Pine,instructor,1,confirmed
L19,Pine,learner,3,duplicate
L20,Elm,learner,3,provisional
`,
  "kitchen.txt": `Catering release for the print workshops

Book one lunch for every attending learner, instructor and steward.
Confirmed plant requests cover distinct people within this headcount.
The dietary list already reflects the registrar's final attendance
changes. Disregard duplicate, withdrawn and provisional requests.
Everyone without a confirmed plant request gets the standard lunch.

Order for all venues combined. Plant lunches are sold in packs of eight
for $55 per pack. Standard lunches come in packs of twelve at $66 per
pack. Round up each category separately. Surplus meals cannot cover a
shortfall in another category. Add a single $23 delivery fee to the
combined order. The kitchen delivers directly to the venues. Meals
consume no space in the equipment van and add no time to its route.
`,
  "funding.csv": `entry,account,direction,amount_usd,status
F01,print,in,2800,cleared
F02,print,in,1200,cleared
F03,weaving,in,750,cleared
F04,print,in,550,pledged
F05,print,out,180,cleared
F06,print,in,400,cleared
F07,print,in,500,cleared
F08,print,out,100,cleared
F09,print,out,240,draft
F10,print,in,320,pledged
F11,weaving,out,125,cleared
`,
  "treasurer.txt": `Treasurer's decision note for Saturday

Opening funds are cleared inflows less cleared outflows in the print
account. The ledger contains prior cash movements only. No expense
for this Saturday has been entered yet. Pledges are unavailable until
cleared. Ignore the weaving account. There is no minimum reserve.

Labour covers the instructors and stewards. Under fixed include the
$135 press operator invoice and $4 for each carton used. Reusable
equipment cases are free. Add fixed, labour and the kitchen invoice
to get the common total. Then add the materials invoice and the van
fare for the offer being evaluated. There are no other costs.

Report BOOK only when both the opening and budget conditions are
met on the chosen offer. Report HOLD if neither supplier qualifies.
This sheet is for review before an order is placed.
`,
}, {
  booking: { code: "RG-49", elm: 73, oak: 70, pine: 83, learners: 226, instructors: 20, stewards: 6 },
  packing: { elm: 84, oak: 80, pine: 95, kits: 259, batches: 9, cartons: 14, spaces: 17, kg: 180 },
  stock: { sheets: 1644, cards: 518, freeSheets: 720, freeCards: 360 },
  common: { meals: 252, plant: 50, mealCost: 1530, labour: 2030, fixed: 191, total: 3751 },
  Sunrise: { quote: "SQ-84", materials: 660, ready: "10:14", van: "V13", slack: 6, spend: 4599 },
  Quay: { quote: "QP-15", materials: 616, ready: "10:41", van: "V17", slack: -13, spend: 4513 },
  decision: { funds: 4620, chosen: "Sunrise", site: "Pine", balance: 21, action: "BOOK" },
});

// The board reuses the same records. Count this as a combined workload,
// never as fresh evidence about either individual task.
const boardSources = { ...arts.sources, ...print.sources };
for (const program of Object.keys(arts.solution)) {
  const notice = program + "-notice.txt";
  boardSources[program + "-terms.txt"] += "\n" + boardSources[notice];
  delete boardSources[notice];
}
const board = fixture("board-packet", `Can you prepare the arts trust's steering meeting register?
I need both agenda items checked against the enclosed records.

First reconcile the June closeout. Apply the closing notices at the end of
each program's terms. Report studio, radio, archive, tours and market with
rider, rows, units, largestId, largestSite, gross, due and action as defined
in closeout.txt.

Then assess Saturday's print workshops. Compare both supply offers, check
the opening times and funding, and recommend what we should book. Include
the seven groups and all their fields exactly as listed in decision.txt.
The Saturday event has its own budget. Leave June settlements out of it.

Return one JSON object with all twelve groups at the top level. Use integer
counts and whole dollars. Keep names and codes exactly as recorded. This
is for review only. Don't initiate payments or place orders.`,
boardSources, { ...arts.solution, ...print.solution });

const jointQuestion = `The steering committee has signed a funding agreement linking June
settlements to Saturday's workshops and the next outreach round. Can you
reconcile the whole register under the new terms, recommend the bookings
and awards, and check our fallback if the first supplier drops out?

Use only the supplied documents. Apply compact.txt last. Return one JSON
object with the five June program groups, the seven print decision groups
and the four extra groups specified in the compact. Copy codes and names
exactly. Use whole numbers for dollars, counts and minutes. We need the
decision record before any money is committed. Don't book or pay anyone.`;

const jointSources = {
  ...boardSources,
  "compact.txt": `Northbank Arts Trust, signed steering agreement NB-77

This supersedes earlier instructions wherever they conflict. The signed
notices at the foot of the program agreements remain in force subject to
the changes below. Use the actual ledger supplied for this meeting. Past
preliminary figures are unsuitable for authorising the new commitments.

Article 1. June settlement

Complete the five June registers under closeout.txt. Use studio, radio,
archive, tours and market with the fields rider, rows, units, largestId,
largestSite, gross, due and action. The insurer approved one additional
$5 per qualifying lantern allowance on the evening walks, on top of the
signed $30 rate. The lantern eligibility test is unchanged. Leave the
original program rider codes on the five registers for reconciliation.
The agreement number belongs only on the portfolio return.

A program counts as released when it meets its unit minimum, including
one with a fully covered bill. A paying program has a positive due. A
capped program has action CAP. Pay each June amount due in full before
considering the new awards. Advances have already been spent and are
already reflected in the calculation of due.

Article 2. Cash available

The portfolio register is a separate cash account from funding.csv.
It starts at zero immediately before the entries in receipts.csv.
Recognise only entries posted by the bank, and only if the stated
condition is met. Test conditions against the final June register for
the named program. An always entry applies even if the program failed.
Released, paying and capped have the meanings in Article 1. A conditional
receipt that fails its test is returned immediately and has zero effect.
Treat each row as a distinct transaction. Subtract qualifying debits
from qualifying credits to obtain net receipts before June settlements.

From net receipts deduct total June due and keep a fixed $200 in reserve.
This gives the surplus. If at least four programs are released, transfer
the largest whole multiple of $50 affordable from the surplus to the
Saturday workshops, up to $600. Otherwise transfer zero. Never use the
reserve to make a transfer. Any surplus after the transfer becomes the
residual available to the outreach fund. Do not subtract these payments
again in the event or outreach accounts.

Article 3. Saturday public opening

Complete all seven groups in decision.txt. The available print funds are
the cleared balance in funding.csv plus the transfer in Article 2. This
is the sole transfer between the two accounts. There is a new fixed $300
room deposit for the event as a whole. It will be returned next month.
Include it in fixed and spend for this decision, once per event.

The radio program has offered a live introduction at every venue. Accept
it automatically only when the program is released and the transfer is at
least $500. The producer and station for the offer come from the largest
eligible premiere, identified by its ledger ID and site. Report that ID
and site even if the live introduction cannot go ahead.

If accepted, charge a single $70 connection fee to common fixed costs.
For each print venue add fifteen minutes to the advertised opening for
the purpose of the setup deadline. The introduction runs in a separate
room while setup continues. Travel times, staffing and the selection of
the first compatible van stay the same. Without the live introduction
there is no connection fee and no time extension. The withdrawn proposal
to change only Pine's opening has no standing under either scenario.

Article 4. Fallback transport check

In a separate contingency calculation assume Sunrise cannot supply the
order. Quay can still ship but will arrive five minutes later than its
already corrected delivery time. Keep all other commitments, including
any live introduction, unchanged. Apply the same loading lead time,
capacity limits, earliest eligible departure rule and venue deadlines
to the delayed order. Report the resulting figures and whether this
fallback works by itself. Do not let the fallback change either regular
offer, the primary recommendation or the outreach award.

Article 5. Outreach grants

The outreach fund has $420 of ring-fenced cash plus the residual from
Article 2. Leave any unspent Saturday balance in the print account.
The field office starts with 30 staff hours. Deduct two hours for each
released June program and three additional hours for each capped program.
Those are reconciliation duties and must be covered before awarding
outreach grants.

Only applications marked accepted with a released host program are
eligible. Count them before testing cost or hours. Fund up to two
applications without splitting awards. Two awards must have different
host programs and different districts. Use the combined cost and hours
against the available cash and staff time. Equality is permitted. Choose
the feasible selection with the greatest total visitor count. Break ties
by lower combined cost, then fewer staff hours and then ascending award
IDs. Count visitors across awards without overlap. Report selected IDs
in ascending order, using NONE for any unused place.

Article 6. Four additional objects on the decision record

portfolio
authority (agreement number), released, paying, capped (program counts),
due (all June payments), credits, debits (qualifying dollar totals, each
positive), net (net receipts), surplus, transfer, residual

broadcast
episode (premiere ledger ID), station (its site), active (true or false),
extension (minutes per venue), fee (total dollars)

fallback
ready (HH:MM), van (service ID), site (smallest margin), slack (signed
minutes), spend (whole event), balance (available print funds less spend),
action (BOOK if feasible on time and budget, otherwise HOLD)

outreach
cash, hours (both available before grants), eligible (application count),
first, second (selected IDs), visitors, spend, usedHours, cashLeft, hoursLeft
`,
  "receipts.csv": `receipt,program,condition,direction,amount_usd,status,description
N01,trust,always,credit,2900,posted,General operating contribution
N02,studio,released,credit,800,posted,Clay education match
N03,studio,capped,credit,150,posted,Overhead relief
N04,radio,released,credit,2200,posted,Broadcast network grant
N05,radio,paying,credit,120,posted,Transmission rebate
N06,archive,released,credit,500,posted,Collections support
N07,tours,paying,credit,400,posted,Visitor partnership
N08,market,paying,credit,950,posted,Independent makers fund
N09,market,capped,credit,90,posted,Equipment supplement
N10,trust,always,debit,125,posted,Account service charge
N11,archive,paying,credit,400,posted,Digitisation top-up
N12,radio,always,debit,100,posted,Studio reservation
N13,studio,released,debit,80,posted,Return of unused glaze fund
N14,studio,paying,credit,220,pending,Regional award
N15,tours,capped,debit,45,posted,Excess cover charge
N16,trust,always,credit,1300,pledged,Anonymous donor
N17,radio,released,debit,200,void,Cancelled link order
N18,market,always,debit,125,pending,Second site reservation
`,
  "applications.csv": `id,host,district,request_usd,hours,visitors,status,project
E01,studio,West,250,10,46,accepted,Coil building
E02,archive,North,160,8,31,accepted,Family albums
E03,tours,South,215,7,37,accepted,Canal history
E04,market,East,195,8,40,accepted,Repair fair
E05,studio,North,300,9,65,accepted,Community tiles
E06,archive,East,260,11,54,accepted,Street photographs
E07,radio,West,390,9,94,accepted,Live stories
E08,radio,East,285,8,67,accepted,Oral history
E09,tours,East,330,7,72,accepted,Waterfront walk
E10,market,North,310,7,64,accepted,Winter crafts
E11,market,South,120,5,85,withdrawn,School makers
E12,archive,West,220,4,91,provisional,Slide night
E13,studio,East,160,3,52,declined,Drop-in pottery
E14,tours,North,190,6,75,provisional,Heritage circuit
`,
};

const jointSolution = {
  ...board.solution,
  tours: { ...arts.solution.tours, gross: 1351, due: 901 },
  common: { ...print.solution.common, fixed: 491, total: 4051 },
  Sunrise: { ...print.solution.Sunrise, spend: 4899 },
  Quay: { ...print.solution.Quay, spend: 4813 },
  decision: { funds: 4970, chosen: "Sunrise", site: "Pine", balance: 71, action: "BOOK" },
  portfolio: { authority: "NB-77", released: 4, paying: 3, capped: 1, due: 4845,
    credits: 5700, debits: 305, net: 5395, surplus: 350, transfer: 350, residual: 0 },
  broadcast: { episode: "R05", station: "Port Signal", active: false, extension: 0, fee: 0 },
  fallback: { ready: "10:46", van: "V18", site: "Oak", slack: -12, spend: 4892, balance: 78, action: "HOLD" },
  outreach: { cash: 420, hours: 19, eligible: 8, first: "E03", second: "E04",
    visitors: 77, spend: 410, usedHours: 15, cashLeft: 10, hoursLeft: 4 },
};

const joint = fixture("joint-review", jointQuestion, jointSources, jointSolution);
joint.updated = fixture(joint.id, jointQuestion, {
  ...jointSources,
  "radio.csv": jointSources["radio.csv"].replace("45,4,4,bilingual,draft", "45,4,4,bilingual,signed"),
}, {
  ...jointSolution,
  radio: { ...arts.solution.radio, rows: 7, units: 222, largestId: "R06", largestSite: "Radio Two",
    gross: 2889, due: 1789, action: "PAY" },
  common: { ...print.solution.common, fixed: 561, total: 4121 },
  Sunrise: { ...print.solution.Sunrise, slack: 21, spend: 4969 },
  Quay: { ...print.solution.Quay, slack: 2, spend: 4883 },
  decision: { funds: 5220, chosen: "Quay", site: "Pine", balance: 337, action: "BOOK" },
  portfolio: { authority: "NB-77", released: 5, paying: 4, capped: 1, due: 6634,
    credits: 8020, debits: 305, net: 7715, surplus: 881, transfer: 600, residual: 281 },
  broadcast: { episode: "R06", station: "Radio Two", active: true, extension: 15, fee: 70 },
  fallback: { ready: "10:46", van: "V18", site: "Oak", slack: 3, spend: 4962, balance: 258, action: "BOOK" },
  outreach: { cash: 701, hours: 17, eligible: 10, first: "E07", second: "E10",
    visitors: 158, spend: 700, usedHours: 16, cashLeft: 1, hoursLeft: 1 },
});

export const cases = [arts, lookup, print, board, joint];
