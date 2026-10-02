// Run: npm run check
// Covers the logic that silently loses data or silently spends money: source
// precedence, review de-duplication, sentiment, Apify mapping, and the budget gate.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canReplace, mergeReviews, sourceRank } from "../src/lib/store";
import type { StoredReview } from "../src/lib/store";
import { branchName, branchPlaceIds, duplicatePlaceId, initialsFor, toneFor } from "../src/lib/branches";
import { branchesWithoutReviews, fetchApifyReviews, mapItems } from "../src/lib/apify";
import { sentimentFor, sentimentSignals, topicsFor } from "../src/lib/review-classify";
import { checkGate, emptyLedger, estimatedCost, monthKey, readLedger, recordRun, reviewsStartDate, writeLedger } from "../src/lib/sync-budget";
import { formatDate, monthKeyFor, zoneOffsetMs, zonedDayEnd, zonedDayStart } from "../src/lib/time";
import { DEFAULT_ROSTER, branchWords, candidateNames, discoverArtists, duplicateSuggestions, excerptAround, matchArtists, readRoster, studioBreakdown, writeRoster } from "../src/lib/artists";
import { ASSIGNABLE_TONES, DEFAULT_SETTINGS, FILTERS, TONES, readSettings, writeSettings } from "../src/lib/settings";
import { deriveReviews } from "../src/lib/derive";
import { replyStyle, styleBrief } from "../src/lib/reply-style";
import { GOOGLE_BUSINESS_REVIEWS, branchNameFromPanelUrl, cleanPlaceId, cleanReviewPanelUrl, ownerReplyUrl, placeIdFrom, reviewPanelId } from "../src/lib/google-links";
import { monthCost, monthlyBudget } from "../src/lib/sync-budget";
import { dayKeyFor } from "../src/lib/time";
import { OPEN_END, dayRange, rankArtists, starsAt } from "../src/lib/mentions";

const OXFORD = "ChIJk12yPTwbdkgRg8YQ9H7woZI";
const LIVERPOOL = "ChIJL_vaIvAhe0gR5N51fKgXSYE";

const review = (id: string, dateISO: string, text = "Great studio, very clean."): StoredReview => ({
  id,
  studio: "Liverpool",
  initials: "AB",
  author: "A B",
  date: formatDate(dateISO),
  dateISO,
  rating: 5,
  text,
  sentiment: "Positive",
  topics: [],
});

// --- source precedence -------------------------------------------------------
assert.equal(sourceRank("business-profile") > sourceRank("apify"), true);
assert.equal(sourceRank("apify") > sourceRank("places"), true);
assert.equal(sourceRank("places") > sourceRank("demo"), true);

// An empty store always accepts a write, however weak the source.
assert.equal(canReplace("demo", null, 0), true);
assert.equal(canReplace("demo", "business-profile", 0), true);

// The bug this exists to prevent: demo/places must never clobber real data.
assert.equal(canReplace("demo", "business-profile", 400), false);
assert.equal(canReplace("places", "business-profile", 400), false);
assert.equal(canReplace("places", "apify", 400), false);
assert.equal(canReplace("demo", "apify", 400), false);

// Upgrades and same-source refreshes are allowed.
assert.equal(canReplace("business-profile", "apify", 400), true);
assert.equal(canReplace("apify", "places", 25), true);
assert.equal(canReplace("apify", "apify", 400), true);

// --- merge -------------------------------------------------------------------
const existing = [review("r1", "2026-01-01T00:00:00Z"), review("r2", "2026-03-01T00:00:00Z")];
const incoming = [review("r2", "2026-03-01T00:00:00Z", "edited text"), review("r3", "2026-06-01T00:00:00Z")];
const merged = mergeReviews(existing, incoming);

assert.equal(merged.length, 3, "r2 must dedupe, not duplicate");
assert.deepEqual(merged.map((entry) => entry.id), ["r3", "r2", "r1"], "newest first");
assert.equal(merged.find((entry) => entry.id === "r2")?.text, "edited text", "incoming wins on conflict");
assert.equal(mergeReviews(existing, []).length, 2, "an empty pull must not erase stored reviews");

// --- branch helpers ----------------------------------------------------------
assert.equal(branchName("Tish Lyon Liverpool ONE"), "Liverpool");
assert.equal(branchName("Tish Lyon Oxford Street"), "Oxford Street");
assert.equal(branchName("Somewhere Unmapped"), "Somewhere Unmapped", "unknown titles pass through");
assert.equal(toneFor("Liverpool"), "blue");
assert.equal(toneFor("Somewhere Unmapped"), "coral", "unknown branches get a default tone");
assert.equal(initialsFor("Ada Lovelace"), "AL");
assert.equal(initialsFor(""), "GB", "blank author must not crash the avatar");
assert.equal(formatDate(undefined), "Recently");
assert.equal(formatDate("not-a-date"), "Recently", "a bad date must not render Invalid Date");

process.env.PLACE_IDS = "{not json";
assert.deepEqual(branchPlaceIds(), [], "malformed config must degrade, not throw");
process.env.PLACE_IDS = JSON.stringify({ Liverpool: LIVERPOOL, Trafford: "" });
assert.deepEqual(branchPlaceIds(), [["Liverpool", LIVERPOOL]], "blank place ids are dropped");

// A studio added in Settings has no reviews until a sync pulls its full history
// (Leicester, 02 Oct 2026: routine syncs only ask for reviews newer than the last
// success, so its back catalogue was never fetched).
{
  const LEICESTER = "ChIJucCSdgBhd0gRtRfhZcIQSEM";
  const branches: Array<[string, string]> = [["Liverpool", LIVERPOOL], ["Oxford Street", OXFORD], ["Leicester", LEICESTER]];
  const held = [
    { studio: "Liverpool", googleMapsUrl: "" },
    // Filed under the listing's own title, but the Maps link carries Oxford's place id: still covered.
    { studio: "John Lewis Oxford Street", googleMapsUrl: `https://www.google.com/maps/search/?api=1&query_place_id=${OXFORD}` },
  ];
  assert.deepEqual(branchesWithoutReviews(branches, held), ["Leicester"], "only the studio no sync has fetched is new");
  assert.deepEqual(branchesWithoutReviews(branches, [{ studio: "leicester" }, ...held]), [], "name match ignores case");
  assert.deepEqual(branchesWithoutReviews([], held), [], "no branches, nothing to backfill");

  // The second paid run asks for exactly the new studios, with no date floor and the backfill ceiling.
  const realFetch = globalThis.fetch;
  const priorToken = process.env.APIFY_TOKEN;
  const priorIds = process.env.PLACE_IDS;
  const bodies: Record<string, unknown>[] = [];
  process.env.APIFY_TOKEN = "selfcheck-token";
  process.env.PLACE_IDS = JSON.stringify(Object.fromEntries(branches));
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).includes("run-sync-get-dataset-items")) {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 });
  }) as typeof fetch;
  try {
    await fetchApifyReviews({ startDate: null, maxReviews: 5000, onlyBranches: ["Leicester"] });
    assert.deepEqual(bodies[0]?.placeIds, [LEICESTER], "only Leicester's place id is sent");
    assert.equal("reviewsStartDate" in (bodies[0] ?? {}), false, "full history: no date floor");
    assert.equal(bodies[0]?.maxReviews, 5000, "the backfill ceiling, not the routine 50");
  } finally {
    globalThis.fetch = realFetch;
    if (priorToken === undefined) delete process.env.APIFY_TOKEN; else process.env.APIFY_TOKEN = priorToken;
    if (priorIds === undefined) delete process.env.PLACE_IDS; else process.env.PLACE_IDS = priorIds;
  }

  // The route charges the backfill to the budget gate up front and only adds it to an incremental run.
  const route = fs.readFileSync(new URL("../src/app/api/sync/route.ts", import.meta.url), "utf8");
  assert.match(route, /projectedReviews = branchCount \* perPlace \+ newBranches\.length \* backfillMaxReviews\(\)/, "the new studios' ceiling is in the projection the budget gate sees");
  assert.match(route, /!full && !branch && held\.source === "apify" && held\.reviews\.length && readLedger\(\)\.lastSuccessAt/, "never on a first sync or an explicit backfill, which are already full history");
  assert.match(route, /fetchApifyReviews\(\{ startDate: null, maxReviews: backfillMaxReviews\(\), onlyBranches: newBranches \}\)/, "one full-history run for the new studios");
}

// Every studio sits inside a John Lewis store, so pointing two branches at one
// listing is an easy mistake. It must fail loudly, not mislabel reviews.
assert.equal(duplicatePlaceId([["Liverpool", LIVERPOOL], ["Trafford", OXFORD]]), null);
assert.equal(duplicatePlaceId([["Liverpool", LIVERPOOL], ["Trafford", LIVERPOOL]]), LIVERPOOL);

// --- sentiment ---------------------------------------------------------------
// Real Tish Lyon reviews that the old keyword-only classifier called Neutral.
assert.equal(sentimentFor("I felt so calm throughout. The piercing itself wasn't painful and I would definitely be back.", 5), "Positive");
assert.equal(sentimentFor("She explained everything clearly and never made us feel rushed, which really helped me stay calm.", 5), "Positive");
assert.equal(sentimentFor("They show you the most expensive jewellery first. That aside, it was in no way a bad experience.", 5), "Positive");

assert.equal(sentimentFor("Lovely staff and a beautiful clean studio.", 1), "Negative");
assert.equal(sentimentFor("Lovely staff and a beautiful clean studio.", 2), "Negative");
assert.equal(sentimentFor("Rude and slow, waited far too long.", 4), "Neutral");
assert.equal(sentimentFor("Great piercer, though I waited a while.", 4), "Positive");
assert.equal(sentimentFor("Rude and slow, waited far too long.", 3), "Negative");
assert.equal(sentimentFor("Lovely and professional but I waited ages.", 3), "Neutral");
assert.equal(sentimentFor("Lovely and professional throughout.", 3), "Positive");
assert.equal(sentimentFor("I had a piercing done here.", 3), "Neutral");

// --- negation & unrated reviews ------------------------------------------------
// A sentiment word inside a negation window is dropped, not counted.
assert.deepEqual(sentimentSignals("wasn't painful at all"), { positive: 0, negative: 0 });
assert.deepEqual(sentimentSignals("never made us feel rushed"), { positive: 0, negative: 0 });
assert.deepEqual(sentimentSignals("it was in no way a bad experience"), { positive: 0, negative: 0 });
assert.deepEqual(sentimentSignals("the studio was not clean"), { positive: 0, negative: 0 });
assert.deepEqual(sentimentSignals("painful and rude"), { positive: 0, negative: 2 });

// Unrated reviews (some sources omit the star field) classify on text alone.
// These are real Tish Lyon reviews that arrived with rating 0.
assert.equal(sentimentFor("Absolutely dreadful service. I explained what I wanted and was ignored.", 0), "Negative");
assert.equal(sentimentFor("The worst", 0), "Negative");
assert.equal(sentimentFor("Staff were condescending and patronizing, made me feel awful.", 0), "Negative");
assert.equal(sentimentFor("Lovely welcoming team, painless and quick.", 0), "Positive");

// Topics: word-boundary matching; "studio" must not trip "stud", "during" not "ring".
assert.deepEqual(topicsFor("The studio was busy during my visit."), []);
assert.deepEqual(topicsFor("Beautiful gold hoops and titanium studs."), ["Jewellery selection"]);
// An owner-added topic matches whole-word, exactly as the old client-side
// matcher did, and a multi-word phrase still works.
assert.deepEqual(topicsFor("The booking system was easy.", [{ name: "Booking", keywords: ["booking system"] }]), ["Booking"]);
assert.deepEqual(topicsFor("Rebooking was easy.", [{ name: "Booking", keywords: ["booking"] }]), [], "topics are whole-word");
assert.deepEqual(topicsFor("anything", [{ name: "Empty", keywords: [] }]), [], "a topic with no keywords matches nothing");

// --- apify mapping -----------------------------------------------------------
// One run covers every branch, so attribution is by place id, not by call order.
const branches: Array<[string, string]> = [["Oxford Street", OXFORD], ["Liverpool", LIVERPOOL]];
const mapped = mapItems(branches, [
  { reviewId: "a1", name: "Ada Lovelace", text: "Spotless studio and the artist was lovely.", stars: 5, publishedAtDate: "2026-05-01T00:00:00Z", placeId: OXFORD, title: "Tish Lyon Luxury Piercing & Jewellery Studio", totalScore: 4.7, reviewsCount: 168, url: "https://maps.google.com/?cid=1" },
  { reviewId: "b1", reviewerName: "Grace Hopper", text: "Booked again already.", stars: 5, publishedAtDate: "2026-05-03T00:00:00Z", placeId: LIVERPOOL, totalScore: 5, reviewsCount: 142 },
  { reviewId: "a2", name: "No Text", text: "   ", stars: 4, publishedAtDate: "2026-05-02T00:00:00Z", placeId: OXFORD },
  { reviewId: "z9", name: "Wrong Place", text: "Different business entirely.", stars: 1, publishedAtDate: "2026-05-04T00:00:00Z", placeId: "ChIJunconfigured0000000000" },
]);

assert.equal(mapped.fetched, 4, "fetched counts every billed row, including ones we drop");
assert.equal(mapped.reviews.length, 3, "rating-only reviews are kept; only unconfigured places are dropped");
const ratingOnly = mapped.reviews.find((entry) => entry.id === "a2");
assert.equal(ratingOnly?.text, "", "no words, but the row survives");
assert.equal(ratingOnly?.sentiment, "Positive", "sentiment comes from the 4-star rating");
assert.deepEqual(ratingOnly?.topics, [], "no text means no topics");
assert.equal(mapped.reviews.find((entry) => entry.id === "a1")?.studio, "Oxford Street", "attribution follows placeId");
assert.equal(mapped.reviews.find((entry) => entry.id === "b1")?.studio, "Liverpool");
assert.equal(mapped.reviews.find((entry) => entry.id === "b1")?.author, "Grace Hopper", "reviewerName is honoured when name is absent");
assert.equal(mapped.reviews.find((entry) => entry.id === "a1")?.initials, "AL");
assert.equal(mapped.errors.length, 1, "an unconfigured place id is reported, not silently ignored");
assert.match(mapped.errors[0], /unconfigured place ids/);

const oxford = mapped.locations.find((entry) => entry.name === "Oxford Street");
assert.equal(oxford?.count, 168, "location count comes from reviewsCount, not the page size");
assert.equal(oxford?.averageRating, 4.7);
assert.equal(mapped.locations.find((entry) => entry.name === "Liverpool")?.tone, "blue");

// --- budget gate -------------------------------------------------------------
// Apify bills per returned review, so this is the money path.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-budget-"));
  process.env.DATA_DIR = dir;
  delete process.env.SYNC_PAUSED;
  delete process.env.APIFY_MONTHLY_REVIEW_BUDGET;
  delete process.env.SYNC_MIN_INTERVAL_HOURS;
  delete process.env.SYNC_OVERLAP_HOURS;

  const now = new Date("2026-08-27T09:00:00Z");
  assert.equal(monthKey(now), "2026-08");
  // 0.4 was pinned here, which meant the money path's own guard was defending an
  // invented rate: the actor's listing says "from $0.30 / 1,000 scraped reviews"
  // (apify.com/compass/google-maps-reviews-scraper, read 03 Sep 2026). It is
  // still only a fallback - the authority is usageTotalUsd on the run object.
  assert.equal(estimatedCost(1000), 0.3, "the fallback rate is Apify's own listed floor, $0.30 per 1k");
  // 496 reviews is the live corpus size, reconciled this audit: 465 have text.
  assert.equal(estimatedCost(496), 0.1488, "a full Tish Lyon backfill at the fallback rate is about 15 cents");

  // No ledger yet: a first run is allowed and pulls full history.
  let gate = checkGate({ now });
  assert.equal(gate.allowed, true, "a first run is never blocked");
  assert.equal(reviewsStartDate(gate.ledger, now), null, "no previous success means no lower bound");

  // After a success the window starts before that success, so a review posted
  // mid-run or indexed late by Google is not missed.
  const ledger = recordRun(emptyLedger(now), 477, 477, now);
  assert.equal(ledger.reviewsFetched, 477);
  assert.equal(ledger.runs, 1);
  assert.equal(ledger.lastSuccessAt, now.toISOString());
  assert.equal(reviewsStartDate(ledger, now), "2026-08-25", "default 48h overlap");
  process.env.SYNC_OVERLAP_HOURS = "24";
  assert.equal(reviewsStartDate(ledger, now), "2026-08-26", "overlap is configurable");
  delete process.env.SYNC_OVERLAP_HOURS;

  // A run that returned nothing must not advance the window, or a gap opens.
  const barren = recordRun(ledger, 0, 0, new Date("2026-08-28T09:00:00Z"));
  assert.equal(barren.lastSuccessAt, ledger.lastSuccessAt, "an empty run must not move lastSuccessAt");
  assert.equal(barren.lastRunAt, "2026-08-28T09:00:00.000Z", "but it still counts as an attempt");

  // Minimum interval defaults to weekly, so a run a day later is refused.
  writeLedger(ledger);
  gate = checkGate({ now: new Date("2026-08-28T09:00:00Z") });
  assert.equal(gate.allowed, false, "default SYNC_MIN_INTERVAL_HOURS is 168 (weekly)");
  if (!gate.allowed) {
    assert.equal(gate.status, 425);
    assert.match(gate.reason, /SYNC_MIN_INTERVAL_HOURS is 168/);
  }

  assert.equal(checkGate({ now: new Date("2026-09-03T09:00:00Z") }).allowed, true, "a week later it runs");

  process.env.SYNC_MIN_INTERVAL_HOURS = "24";
  assert.equal(checkGate({ now: new Date("2026-08-28T09:00:00Z") }).allowed, true, "interval is configurable");
  process.env.SYNC_MIN_INTERVAL_HOURS = "168";
  assert.equal(checkGate({ now: new Date("2026-08-28T09:00:00Z"), force: true }).allowed, true, "force bypasses the interval");

  // Pause is the kill switch: force must not defeat it.
  process.env.SYNC_PAUSED = "1";
  const paused = checkGate({ now, force: true });
  assert.equal(paused.allowed, false, "SYNC_PAUSED must not be bypassable by force");
  if (!paused.allowed) assert.equal(paused.status, 423);
  delete process.env.SYNC_PAUSED;

  // Nor must force defeat the monthly budget.
  process.env.APIFY_MONTHLY_REVIEW_BUDGET = "100";
  const broke = checkGate({ now, force: true });
  assert.equal(broke.allowed, false, "the monthly budget must not be bypassable by force");
  if (!broke.allowed) assert.equal(broke.status, 429);
  process.env.APIFY_MONTHLY_REVIEW_BUDGET = "20000";
  assert.equal(checkGate({ now, force: true }).allowed, true);

  // Month rollover zeroes spend but keeps the window, or the next run would
  // refetch the whole history and bill for all of it.
  const next = readLedger(new Date("2026-09-01T00:00:00Z"));
  assert.equal(next.month, "2026-09");
  assert.equal(next.reviewsFetched, 0, "spend counters reset");
  assert.equal(next.lastSuccessAt, ledger.lastSuccessAt, "the date window survives rollover");
  assert.notEqual(reviewsStartDate(next, new Date("2026-09-01T00:00:00Z")), null, "so it stays incremental");

  delete process.env.SYNC_MIN_INTERVAL_HOURS;
  delete process.env.APIFY_MONTHLY_REVIEW_BUDGET;
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- admin accounts ----------------------------------------------------------
// ADMIN_PASSWORD must be authoritative. Seeding alone would leave a compromised
// hash in place on a persistent volume after the env var was rotated.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-admin-"));
  process.env.DATA_DIR = dir;
  process.env.ADMIN_EMAILS = "hemant@wbj.team,admin@tishlyon.com";
  process.env.ADMIN_PASSWORD = "first-password";

  const { authenticate, ensureAdmin, listUsers, addUser, setPassword } = await import("../src/lib/app-auth");

  ensureAdmin();
  assert.deepEqual(listUsers().map((user) => user.email).sort(), ["admin@tishlyon.com", "hemant@wbj.team"]);
  assert.equal(listUsers().every((user) => user.role === "admin"), true, "every ADMIN_EMAILS entry gets the admin role");
  assert.equal(authenticate("hemant@wbj.team", "first-password")?.role, "admin");
  assert.equal(authenticate("admin@tishlyon.com", "first-password")?.role, "admin");

  addUser("staff@tishlyon.com", "staff-password");

  process.env.ADMIN_PASSWORD = "rotated-password";
  ensureAdmin();
  assert.equal(authenticate("hemant@wbj.team", "first-password"), null, "rotating ADMIN_PASSWORD must invalidate the old one");
  assert.equal(authenticate("hemant@wbj.team", "rotated-password")?.role, "admin");
  assert.equal(authenticate("staff@tishlyon.com", "staff-password")?.email, "staff@tishlyon.com", "member passwords are untouched");
  assert.equal(authenticate("staff@tishlyon.com", "rotated-password"), null, "members must not inherit the admin password");

  // Admin-driven reset is the only password-recovery path; pin it.
  setPassword("staff@tishlyon.com", "a-new-staff-pass");
  assert.equal(authenticate("staff@tishlyon.com", "staff-password"), null, "reset must invalidate the old password");
  assert.equal(authenticate("staff@tishlyon.com", "a-new-staff-pass")?.email, "staff@tishlyon.com");
  assert.throws(() => setPassword("staff@tishlyon.com", "short"), /at least 10/, "reset enforces the minimum length");
  assert.throws(() => setPassword("nobody@tishlyon.com", "long-enough-pass"), /No account/);

  JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8"));

  // Losing users.json while the process is alive must not lock everyone out.
  // Memoising the whole of ensureAdmin() did exactly that: the memo skipped
  // reseeding, so no admin existed and only a redeploy could recover.
  fs.rmSync(path.join(dir, "users.json"));
  ensureAdmin();
  assert.equal(authenticate("hemant@wbj.team", "rotated-password")?.role, "admin", "a deleted user store is reseeded, not memoised away");

  fs.rmSync(dir, { recursive: true, force: true });
}

// --- UK time handling ---------------------------------------------------------
// Everyone using this dashboard is in the UK, and review timestamps are stored
// as UTC, so every boundary and every rendered date must resolve in Europe/London.
{
  const HOUR = 3600000;

  // Summer: London is UTC+1, so a UK day starts the previous evening in UTC.
  assert.equal(new Date(zonedDayStart("2026-06-30")).toISOString(), "2026-06-29T23:00:00.000Z");
  assert.equal(new Date(zonedDayEnd("2026-06-30")).toISOString(), "2026-06-30T22:59:59.999Z");

  // Winter: London is UTC+0, so UK days and UTC days coincide.
  assert.equal(new Date(zonedDayStart("2026-01-31")).toISOString(), "2026-01-31T00:00:00.000Z");
  assert.equal(new Date(zonedDayEnd("2026-01-31")).toISOString(), "2026-01-31T23:59:59.999Z");

  // The two DST transition days are not 24 hours long. A fixed 24-hour span
  // spilled into 30 March and cut the last hour off 25 October.
  const dayLength = (date: string) => (zonedDayEnd(date) - zonedDayStart(date) + 1) / HOUR;
  assert.equal(dayLength("2026-03-29"), 23, "clocks go forward: a 23-hour day");
  assert.equal(dayLength("2026-10-25"), 25, "clocks go back: a 25-hour day");
  assert.equal(dayLength("2026-06-30"), 24);
  assert.equal(dayLength("2026-01-31"), 24);

  assert.equal(Number.isNaN(zonedDayStart("not-a-date")), true);
  assert.equal(Number.isNaN(zonedDayEnd("not-a-date")), true);

  // Rendering: the same stored timestamp must read the same on the server
  // (Railway runs UTC) and in a UK browser.
  assert.equal(formatDate("2026-06-30T23:30:00Z"), "01 Jul 2026", "23:30 UTC on 30 June is already 1 July in BST");
  assert.equal(formatDate("2026-06-30T22:30:00Z"), "30 Jun 2026");
  assert.equal(formatDate("2026-01-15T23:30:00Z"), "15 Jan 2026", "no shift under GMT");
  assert.equal(formatDate(undefined), "Recently");
  assert.equal(formatDate("not-a-date"), "Recently");

  // The spend ledger's month is the UK month, so a run late on 30 June in BST
  // counts against July - the business's own month, not UTC's.
  assert.equal(monthKeyFor(new Date("2026-06-30T23:30:00Z")), "2026-07");
  assert.equal(monthKeyFor(new Date("2026-06-30T22:30:00Z")), "2026-06");

  assert.equal(zoneOffsetMs(Date.parse("2026-06-15T12:00:00Z")) / HOUR, 1, "BST is UTC+1");
  assert.equal(zoneOffsetMs(Date.parse("2026-01-15T12:00:00Z")) / HOUR, 0, "GMT is UTC+0");
}

// --- artist mentions ----------------------------------------------------------
// The core feature. Every positive case below is a real production review that
// the previous regex extractor missed; every negative case is something a
// broadened regex would wrongly have called an artist.
{
  const R = DEFAULT_ROSTER;
  const one = (text: string) => matchArtists(text, R);

  // The four reviews the owner reported, verbatim.
  assert.deepEqual(one("Hannah guided me through the process very efficiently and I'm very happy with the result!"), ["Hannah"]);
  assert.deepEqual(one("I went store today to buy a new earring, Inka was so helpful and knowledgeable."), ["Inka"]);
  assert.deepEqual(one("Went in for my conch pierced with my sister, amazing service , Izzy was so nice and the piercing was so quick and simply! 100% recommend"), ["Izzy"]);
  assert.deepEqual(one("We had a fabulous experience here today. Izzy really looked after my daughter who had her first ears pierced today"), ["Izzy"]);
  assert.deepEqual(one("Izzy had great customer service"), ["Izzy"]);

  // Lower case, possessive, and mid-sentence all have to work.
  assert.deepEqual(one("izzy was lovely"), ["Izzy"], "reviewers write names in lower case");
  assert.deepEqual(one("Izzy's aftercare advice was spot on"), ["Izzy"], "possessive still matches");
  assert.deepEqual(one("Highly recommend Izzy!!"), ["Izzy"], "trailing punctuation is a word boundary");

  // Aliases collapse to one canonical name, or the leaderboard splits a person.
  assert.deepEqual(one("Steph was brilliant"), ["Stephanie"]);
  assert.deepEqual(one("Rihanna was so gentle"), ["Rianna"]);
  assert.deepEqual(one("Brook did my helix"), ["Brooke"]);
  assert.deepEqual(one("Mollie was great"), one("Molly was great"), "both spellings resolve to the same single artist");
  assert.equal(one("Mollie was great").length, 1);

  // Negative cases. These are why the roster decides and heuristics only suggest.
  assert.deepEqual(one("Lovely little spot inside John Lewis on Oxford Street"), [], "the venue and the branch are not artists");
  assert.deepEqual(one("Tish Lyon was recommended to me by a friend"), [], "the business is not an artist");
  assert.deepEqual(one("Had my helix and conch done, titanium jewellery"), [], "piercing vocabulary is not a name");
  assert.deepEqual(one(""), [], "a rating-only review names nobody");

  // A name that merely contains a roster name must not match.
  assert.deepEqual(one("The studio was spotless and reassuring throughout"), [], "no substring matching");

  // Ambiguous names need a capital; unambiguous ones do not.
  assert.deepEqual(one("Jade was fantastic"), ["Jade"]);
  // This used to assert []. The rule changed on the owner's instruction, and the
  // measurement backed it: "jade" never occurs lower-case in the 465 real
  // reviews, while the same blanket rule was costing Boo 2 of her 20 real
  // mentions. So the ordinary word now matches - and the remedy is the
  // per-artist guard below, offered by the UI with the counts attached.
  assert.deepEqual(one("the jade coloured stud was pretty"), ["Jade"], "case no longer decides, by design");
  const jadeGuarded = { ...R, artists: R.artists.map((a) => (a.name === "Jade" ? { ...a, requireCapital: true } : a)) };
  assert.deepEqual(matchArtists("the jade coloured stud was pretty", jadeGuarded), [], "and the guard restores the old behaviour for one name");
  assert.deepEqual(matchArtists("Jade was fantastic", jadeGuarded), ["Jade"], "without losing the real mentions");

  // Multi-artist reviews keep both.
  assert.deepEqual(one("Gemma pierced me and Shannon sorted the jewellery").sort(), ["Gemma", "Shannon"]);

  // Discovery proposes, it never decides.
  const UNROSTERED = "Marguerite";
  assert.equal(DEFAULT_ROSTER.artists.some((a) => a.name === UNROSTERED), false, "the example name must genuinely be off the roster");
  assert.equal(candidateNames(`${UNROSTERED} was so patient with my daughter`).includes(UNROSTERED), true, "an unrostered name is still proposed");
  assert.deepEqual(matchArtists(`${UNROSTERED} was so patient with my daughter`, R), [], "but it does not count until added");
  assert.equal(candidateNames("me was here").includes("me"), false, "a lower-case word is not a candidate");
  assert.equal(candidateNames("John Lewis was busy").includes("John"), false, "a capitalised pair is a brand, not a first name");

  // Two independent reviews before a suggestion surfaces.
  const once = discoverArtists([{ text: `${UNROSTERED} was lovely`, studio: "Trafford" }], R);
  assert.deepEqual(once, [], "one mention is not enough to suggest at the default threshold");
  const twice = discoverArtists([
    { text: `${UNROSTERED} was lovely`, studio: "Trafford" },
    { text: `${UNROSTERED} did my lobes`, studio: "Oxford Street" },
  ], R);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].name, UNROSTERED);
  assert.equal(twice[0].count, 2);

  // A real artist can sit below the threshold - Inka has exactly one mention in
  // the live corpus - so minCount=1 has to make single mentions reachable. That
  // is what stops a genuine name being invisible the way Paige was.
  const rare = discoverArtists([{ text: `${UNROSTERED} was lovely`, studio: "Trafford" }], R, 1);
  assert.equal(rare.length, 1, "minCount 1 surfaces a single mention");
  assert.equal(rare[0].count, 1);

  // The seed roster itself. The first version was generated from the OLD broken
  // extractor's output, which silently lost real artists (Paige, named in six
  // reviews, scored 1 and fell below the cut) and carried four aliases that
  // appear in no review. These guard that class of contamination.
  const seedTerms = DEFAULT_ROSTER.artists.flatMap((a) => [a.name, ...a.aliases]);

  // No term may be something the discovery grammar itself would reject - that
  // combination means the seed and the grammar disagree about what a name is.
  for (const term of seedTerms) {
    assert.equal(candidateNames(`${term} was lovely`).includes(term), true, `${term} must be a name the grammar accepts`);
  }

  // A term appearing twice would make matching order-dependent: the same review
  // would credit whichever artist happened to be reached first.
  assert.equal(new Set(seedTerms.map((t) => t.toLowerCase())).size, seedTerms.length, "no seed term may be duplicated across artists");

  // Every seed artist starts unscoped, so seeding cannot silently restrict
  // anyone to a branch nobody chose.
  assert.equal(DEFAULT_ROSTER.artists.every((a) => a.studios.length === 0), true, "seeded artists must start unscoped");

  // The names the owner reported as missing are on it.
  for (const who of ["Paige", "Inka", "Hannah", "Izzy"]) {
    assert.equal(DEFAULT_ROSTER.artists.some((a) => a.name === who), true, `${who} must be on the seed roster`);
  }

  // Studio scoping: how two people sharing a first name at different branches
  // stay separate, without hardcoding any rule about who works where.
  const scoped = {
    artists: [
      { name: "Izzy", aliases: [], studios: ["Liverpool"] },
      { name: "Paige", aliases: [], studios: [] },
    ],
    blocked: [],
    distinctPairs: [],
    updatedAt: null,
  };
  assert.deepEqual(matchArtists("Izzy was lovely", scoped, "Liverpool"), ["Izzy"], "matches at a studio she is scoped to");
  assert.deepEqual(matchArtists("Izzy was lovely", scoped, "Trafford"), [], "a different branch's Izzy is not her");
  assert.deepEqual(matchArtists("Paige was lovely", scoped, "Trafford"), ["Paige"], "an unscoped artist counts everywhere");
  assert.deepEqual(matchArtists("Paige was lovely", scoped, "Edinburgh"), ["Paige"]);
  // Omitting the studio ignores scoping, which is what the breakdown needs in
  // order to show where a name appears before anyone decides how to scope it.
  assert.deepEqual(matchArtists("Izzy was lovely", scoped, undefined), ["Izzy"], "scoping is ignored with no studio");

  // An empty studio list must mean "everywhere", never "nowhere" - that default
  // is what stops scoping from splitting an artist who covers two branches.
  const unscopedOnly = { artists: [{ name: "Boo", aliases: [], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null };
  for (const studio of ["Trafford", "Liverpool", "Bluewater", "Oxford Street", "Edinburgh"]) {
    assert.deepEqual(matchArtists("Boo was great", unscopedOnly, studio), ["Boo"], `unscoped artist counts at ${studio}`);
  }

  // The breakdown reports where a name appears and flags multi-studio names as a
  // hint, without changing what matches.
  const usage = studioBreakdown([
    { text: "Izzy was lovely", studio: "Liverpool" },
    { text: "Izzy did my helix", studio: "Trafford" },
    { text: "Paige was lovely", studio: "Trafford" },
  ], { artists: [{ name: "Izzy", aliases: [], studios: [] }, { name: "Paige", aliases: [], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null });
  const izzy = usage.find((u) => u.name === "Izzy");
  assert.equal(izzy?.multiStudio, true, "two studios is flagged as worth a look");
  assert.deepEqual(izzy?.studios.map((x) => x.studio).sort(), ["Liverpool", "Trafford"]);
  assert.equal(usage.find((u) => u.name === "Paige")?.multiStudio, false, "one studio is not flagged");

  // Similarity ranks, it does not decide identity: Holly and Molly are different
  // people and must only ever be offered as a suggestion.
  const pairs = duplicateSuggestions(R);
  assert.equal(pairs.some((p) => [p.a, p.b].sort().join("/") === "Gemma/Jemma"), true, "a similar pair is surfaced for confirmation");
  // The figure quoted in the file's own comment, pinned so the two cannot drift.
  // It said 0.80 for Holly/Molly, which nobody had measured; it is 0.75.
  const twoNames = (a: string, b: string) => duplicateSuggestions({
    artists: [{ name: a, aliases: [], studios: [] }, { name: b, aliases: [], studios: [] }],
    blocked: [], distinctPairs: [], updatedAt: null,
  });
  assert.equal(twoNames("Holly", "Molly")[0]?.similarity, 0.75, "Holly/Molly score exactly what the comment claims");
  assert.equal(twoNames("Mollie", "Molly").length, 0, "and a pair below the threshold is not offered as a duplicate");
  assert.deepEqual(one("Gemma was great"), ["Gemma"], "and never auto-merged");
  assert.deepEqual(one("Jemma was great"), ["Jemma"], "both stay separate until someone says otherwise");
  // Every suggested pair must still be two distinct roster entries; a suggestion
  // that had already been applied would mean similarity decided identity.
  for (const pair of pairs) {
    assert.notEqual(pair.a, pair.b);
    assert.equal(one(`${pair.a} was great`).length, 1);
  }
}

// ---------------------------------------------------------------------------
// Regressions from the 03 Sep 2026 audit. Each of these shipped once.
// ---------------------------------------------------------------------------

{
  // FABRICATED EVIDENCE. `\b` written singly inside a template literal is the
  // U+0008 backspace character, so this searched every review for a control
  // character, always missed, and always fell back to the first 180 chars. The
  // owner was confirming staff against text that need not name them.
  const long = "x".repeat(300) + " Paige was wonderful with my daughter";
  const excerpt = excerptAround(long, "Paige");
  assert.match(excerpt, /\bPaige\b/, "an excerpt must contain the name it is evidence for");
  assert.equal(excerptAround("no such person here", "Paige"), "", "and says nothing rather than showing an unrelated slice");
  // The class, not just the instance: a single-escaped boundary in a template
  // literal is silently a backspace.
  assert.equal(new RegExp(`\b`).source.charCodeAt(0), 8, "single-escaped \\b in a template literal is U+0008");
  assert.equal(new RegExp(`\\b`).source.charCodeAt(0), 92, "doubled is a real word boundary");
}

{
  // A roster entry typed in lower case could never match, because the
  // capitalisation check was applied to the owner's spelling, not the review's.
  // That fix still matters, and is what the first and last assertions pin.
  const lower = { artists: [{ name: "rose", aliases: [], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null };
  assert.deepEqual(matchArtists("Rose was lovely", lower), ["rose"], "the name matches however the owner typed it");
  assert.deepEqual(matchArtists("ROSE was lovely", lower), ["rose"], "including all caps");
  // The middle assertion used to expect []. Case no longer decides on its own -
  // the owner's instruction, and the measurement agreed: no ordinary-word name
  // on the real roster occurs lower-case, while the blanket rule was silently
  // costing Boo 2 of her 20 mentions. The guard is now per artist.
  assert.deepEqual(matchArtists("the prices rose sharply", lower), ["rose"], "an ordinary word matches by default");
  const guardedRose = { ...lower, artists: [{ name: "rose", aliases: [], studios: [], requireCapital: true }] };
  assert.deepEqual(matchArtists("the prices rose sharply", guardedRose), [], "and the per-artist guard excludes it");
  assert.deepEqual(matchArtists("Rose was lovely", guardedRose), ["rose"], "while still matching the real mention");
}

{
  // Real names in the live corpus that the old [A-Z][a-z]{1,14} bound mangled:
  // "Mary-Ann" was proposed as the fragment "Ann", "MariAnn" as nothing at all.
  assert.ok(candidateNames("Hannah and Mary-Ann made my daughter feel at ease").includes("Mary-Ann"), "a hyphenated name survives whole");
  assert.ok(!candidateNames("Hannah and Mary-Ann made my daughter feel at ease").includes("Ann"), "and is not reported as a fragment");
  assert.ok(candidateNames("Mia and MariAnn are brilliant").includes("MariAnn"), "an internal capital survives whole");
  // A compound must be screened segment by segment or "Thank-you" gets through
  // a list that already contains "thank".
  assert.ok(!candidateNames("Thank-you was lovely").includes("Thank-you"), "a compound with a blocked segment is rejected");
  // Possessives still yield the bare name.
  assert.ok(candidateNames("Izzy's placement was perfect").includes("Izzy"), "a possessive still yields the name");
}

{
  // Sentence punctuation ends a negation's reach. Without it "No" reached across
  // the full stop and cancelled "Rude", so real complaints scored Neutral.
  assert.deepEqual(sentimentSignals("No problems. Rude staff."), { positive: 0, negative: 1 }, "a full stop ends a negation");
  assert.equal(sentimentFor("No problems. Rude staff.", 3), "Negative");
  assert.equal(sentimentFor("Nothing bad. Dirty studio though.", 3), "Negative");
  // But a negation still works inside its own clause.
  assert.deepEqual(sentimentSignals("wasn't painful at all"), { positive: 0, negative: 0 });
  assert.deepEqual(sentimentSignals("not cheap but lovely"), { positive: 1, negative: 0 }, "and 'but' still releases it");

  // The typographic apostrophe. Google reviews use U+2019 in 75 of 465 reviews,
  // 36 inside a negator, and the tokenizer split "wasn’t" into "wasn" + "t".
  assert.deepEqual(
    sentimentSignals("couldn’t recommend more"),
    sentimentSignals("couldn't recommend more"),
    "a typographic apostrophe must negate exactly like a straight one",
  );
  assert.deepEqual(sentimentSignals("wasn’t painful"), { positive: 0, negative: 0 });
}

{
  // The cut points belong to the owner. Hardcoded, a five-star rant was
  // unreachable and no human could correct it.
  const rant = "I got an infection and it was botched, awful and dirty.";
  assert.equal(sentimentFor(rant, 5, DEFAULT_SETTINGS.sentiment), "Positive", "by default the stars stand");
  assert.equal(sentimentFor(rant, 5, { negativeAtOrBelow: 2, positiveAtOrAbove: 6, textDecidesAtOrBelow: 5 }), "Negative", "and the owner can make the text decide");
  // The defaults must reproduce the pre-audit hardcoded behaviour exactly, or a
  // deploy silently reclassifies the whole corpus.
  assert.deepEqual(DEFAULT_SETTINGS.sentiment, { negativeAtOrBelow: 2, positiveAtOrAbove: 5, textDecidesAtOrBelow: 3 });
  assert.equal(sentimentFor("Rude and slow, waited far too long.", 4), "Neutral", "4 stars: only a wholly negative body pulls it down");
  assert.equal(sentimentFor("Great piercer, though I waited a while.", 4), "Positive", "and mixed text leaves it Positive");
  assert.equal(sentimentFor("Rude and slow, waited far too long.", 3), "Negative", "3 stars: the text decides");
  // A blank or corrupt settings file must not silently reclassify the corpus.
  assert.deepEqual(readSettings().sentiment, DEFAULT_SETTINGS.sentiment);
}

{
  // Topics are the owner's list, so deleting one actually removes its tags -
  // it used to write localStorage while the server kept tagging every review.
  assert.deepEqual(topicsFor("Beautiful gold hoops", DEFAULT_SETTINGS.topics), ["Jewellery selection"]);
  assert.deepEqual(topicsFor("Beautiful gold hoops", []), [], "an empty topic list yields no tags");
  assert.deepEqual(
    topicsFor("Far too expensive", [{ name: "Price & value", keywords: ["expensive", "overpriced"] }]),
    ["Price & value"],
    "and an added topic tags immediately",
  );
  // The substring guard that once tagged 13 of 22 reviews wrongly.
  assert.deepEqual(topicsFor("The studio was busy", [{ name: "Jewellery", keywords: ["stud"] }]), [], "studio is not stud");
  assert.deepEqual(topicsFor("she was reassuring", [{ name: "Jewellery", keywords: ["ring"] }]), [], "reassuring is not ring");
  // A regex metacharacter in a user-typed keyword must not throw or match wildly.
  assert.deepEqual(topicsFor("anything at all", [{ name: "Odd", keywords: [".*"] }]), [], "a metacharacter is escaped, not honoured");
}

{
  // MONEY. The gate compared spend-so-far only, so at 19,999 of 20,000 a
  // 25,000-row backfill still passed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-gate-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  process.env.APIFY_MONTHLY_REVIEW_BUDGET = "20000";
  try {
    const now = new Date();
    writeLedger({ ...emptyLedger(now), reviewsFetched: 19999, runs: 1 });
    assert.equal(checkGate({ force: true, now }).allowed, true, "under the cap with no projection stated, it runs");
    const big = checkGate({ force: true, now, projectedReviews: 25000 });
    assert.equal(big.allowed, false, "a run that would blow the cap is refused before it spends");
    assert.equal(big.allowed === false && big.status, 429);

    // A billed-but-lost run must still be charged, or the cap drifts above the
    // real figure. The window must NOT advance, or those reviews are never
    // fetched again.
    const before = readLedger(now);
    const after = recordRun(before, 0, 0, now, { billedUsd: 0.12, billedItems: 400 });
    assert.equal(after.reviewsFetched, before.reviewsFetched + 400, "spend is charged for what Apify processed");
    assert.equal(after.lastSuccessAt, before.lastSuccessAt, "but a lost run does not advance the window");
    assert.equal(after.history[0].costUsd, 0.12, "and Apify's own figure is kept");

    // Corrupt timestamps used to fail OPEN - the interval gate off, and the
    // start date null, which is the full history and the most expensive run.
    writeLedger({ ...emptyLedger(now), lastRunAt: "not a date", lastSuccessAt: "also not a date" } as never);
    const corrupt = readLedger(now);
    assert.equal(corrupt.lastRunAt, null, "an unparseable timestamp is treated as absent");
    assert.equal(corrupt.lastSuccessAt, null);
    // history typed as a string used to survive and throw on .filter
    writeLedger({ ...emptyLedger(now), history: "oops" } as never);
    assert.deepEqual(readLedger(now).history, [], "a non-array history is discarded");

    // Cost reporting says how much of itself is measured.
    const mixed = { ...emptyLedger(now), reviewsFetched: 1000, history: [{ at: now.toISOString(), reviews: 400, newReviews: 1, costUsd: 0.12 }] };
    const spend = monthCost(mixed);
    assert.equal(spend.measuredUsd, 0.12, "measured spend comes from Apify");
    assert.equal(spend.fullyMeasured, false, "and the remainder is flagged as an estimate");
    assert.equal(monthCost({ ...mixed, reviewsFetched: 400 }).fullyMeasured, true);
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(monthlyBudget(), 20000, "one definition of the budget, not three");
}

{
  // AUTH. None of this was covered, which is exactly what CLAUDE.md says to pin.
  // Imported here rather than at the top of the file: app-auth resolves
  // ADMIN_EMAILS at module load, so a static import would freeze it before the
  // admin block above sets the variable it is testing.
  const { APP_COOKIE, MIN_PASSWORD_LENGTH, sessionCookieOptions, signValue, verifyValue } = await import("../src/lib/app-auth");
  const signed = signValue({ email: "a@b.c", issuedAt: Date.now() });
  assert.ok(verifyValue<{ email: string }>(signed)?.email === "a@b.c", "a signed cookie round-trips");
  // Tamper with the payload and the signature must reject it.
  const [payload, signature] = signed.split(".");
  const swapped = Buffer.from(JSON.stringify({ email: "admin@wbj.team", issuedAt: Date.now() })).toString("base64url");
  assert.equal(verifyValue(`${swapped}.${signature}`), null, "a re-written payload is rejected");
  assert.equal(verifyValue(`${payload}.deadbeef`), null, "a wrong signature is rejected");
  assert.equal(verifyValue("garbage"), null);
  assert.equal(verifyValue(""), null);
  // The cookie's own maxAge must track the server-side check, not drift from it.
  const options = sessionCookieOptions();
  assert.equal(options.httpOnly, true);
  assert.equal(options.sameSite, "lax");
  assert.equal(options.path, "/");
  assert.ok(options.maxAge > 0);
  assert.equal(APP_COOKIE, "sentilense_user");
  assert.ok(MIN_PASSWORD_LENGTH >= 10);
}

{
  // Dates resolve in Europe/London everywhere, including "today".
  // 2026-06-30T23:30Z is already 1 July in BST.
  assert.equal(dayKeyFor(new Date("2026-06-30T23:30:00Z")), "2026-07-01", "the UK day, not the UTC day");
  assert.equal(dayKeyFor(new Date("2026-01-15T23:30:00Z")), "2026-01-15", "and GMT in winter");
  assert.equal(dayKeyFor(new Date("2026-06-30T22:59:00Z")), "2026-06-30");
}

{
  // Seed integrity, restated after the grammar changed: every seeded term must
  // still be a name the grammar itself accepts.
  for (const artist of DEFAULT_ROSTER.artists) {
    for (const term of [artist.name, ...artist.aliases]) {
      assert.ok(
        candidateNames(`${term} was lovely`).includes(term),
        `seed term ${term} must be a name the discovery grammar accepts`,
      );
    }
  }
}

{
  // SHARED SEED MUTATION. Both readers returned the module-level default object
  // itself when no file existed - the state on a fresh deploy - and the admin
  // routes mutate what they are handed in place. The first topic or artist edit
  // therefore rewrote the seed for the whole process, and "reset to defaults"
  // reset to the corrupted copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-seed-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const seedTopics = DEFAULT_SETTINGS.topics.length;
    const first = readSettings();
    first.topics.push({ name: "Injected", keywords: ["injected"] });
    first.topics[0].keywords.push("injected-keyword");
    first.overrides["x"] = "Negative";
    assert.equal(DEFAULT_SETTINGS.topics.length, seedTopics, "mutating a read must not grow the seed");
    assert.equal(readSettings().topics.length, seedTopics, "and the next read is unaffected");
    assert.ok(!DEFAULT_SETTINGS.topics[0].keywords.includes("injected-keyword"), "nested arrays are copied too");
    assert.deepEqual(readSettings().overrides, {}, "and so is the overrides map");

    const seedArtists = DEFAULT_ROSTER.artists.length;
    const roster = readRoster();
    roster.artists.push({ name: "Injected", aliases: [], studios: [] });
    roster.blocked.push("injected");
    roster.artists[0].aliases.push("injected-alias");
    roster.artists[0].studios.push("Nowhere");
    assert.equal(DEFAULT_ROSTER.artists.length, seedArtists, "mutating a read must not grow the seed roster");
    assert.equal(readRoster().artists.length, seedArtists);
    assert.deepEqual(readRoster().blocked, [], "nor the blocked list");
    assert.ok(!DEFAULT_ROSTER.artists[0].aliases.includes("injected-alias"), "nested aliases are copied");
    assert.ok(!DEFAULT_ROSTER.artists[0].studios.includes("Nowhere"), "and so are studios - a stray scope would silently drop reviews");
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- login throttle, password hashing, same-origin gate (S5/S6, S12, S13, S18, S19) ---
// Imported here rather than at the top for the reason stated in the cookie block
// above: app-auth resolves ADMIN_EMAILS at module load.
{
  const {
    LOGIN_MAX_FAILURES,
    LOGIN_MAX_FAILURES_PER_IP,
    LOGIN_WINDOW_MS,
    authenticate,
    clientIp,
    isSameOrigin,
    loginRetryAfterMs,
    recordLoginFailure,
    setPassword,
    trackedLoginKeys,
  } = await import("../src/lib/app-auth");

  const t0 = Date.UTC(2026, 8, 3, 12, 0, 0);
  const ip = "203.0.113.9";

  // The lockout still locks.
  for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) recordLoginFailure("locked@tishlyon.com", ip, t0);
  assert.ok(loginRetryAfterMs("locked@tishlyon.com", ip, t0) > 0, "failures up to the limit lock the account");
  assert.ok(loginRetryAfterMs("locked@tishlyon.com", ip, t0 + LOGIN_WINDOW_MS - 1) > 0, "and stay locked for the whole window");

  // DECAY. The old record was { count, lockedUntil } and count never reset, so
  // one wrong password every 15 minutes kept a real account locked out for as
  // long as the process lived - an unauthenticated denial of service.
  assert.equal(loginRetryAfterMs("locked@tishlyon.com", ip, t0 + LOGIN_WINDOW_MS), 0, "the window slides, so an honest user recovers by waiting");
  recordLoginFailure("locked@tishlyon.com", ip, t0 + LOGIN_WINDOW_MS);
  assert.equal(loginRetryAfterMs("locked@tishlyon.com", ip, t0 + LOGIN_WINDOW_MS), 0, "and one late attempt does not re-lock it");

  // PRUNING. Keyed by email with no expiry, the map grew one entry for every
  // address ever typed at the login form and never gave the memory back.
  for (let i = 0; i < 200; i += 1) recordLoginFailure(`junk${i}@nowhere.test`, `198.51.100.${i % 250}`, t0);
  assert.ok(trackedLoginKeys() > 200, "junk addresses are tracked while they are recent");
  recordLoginFailure("real@tishlyon.com", ip, t0 + 10 * LOGIN_WINDOW_MS);
  assert.equal(trackedLoginKeys(), 2, "one later attempt sweeps every aged-out key, not just its own");

  // PER IP. Spraying one password across many accounts kept every per-email
  // counter at 1, so the old limiter never fired.
  const t1 = t0 + 100 * LOGIN_WINDOW_MS;
  for (let i = 0; i < LOGIN_MAX_FAILURES_PER_IP; i += 1) recordLoginFailure(`spray${i}@tishlyon.com`, "192.0.2.7", t1);
  assert.ok(loginRetryAfterMs("never-typed@tishlyon.com", "192.0.2.7", t1) > 0, "one client spraying many accounts is throttled");
  assert.equal(loginRetryAfterMs("never-typed@tishlyon.com", "198.51.100.4", t1), 0, "and another client is unaffected");

  const request = (headers: Record<string, string>) => new Request("http://sentilense.test/api/auth/logout", { method: "POST", headers });
  assert.equal(clientIp(request({ "x-forwarded-for": "203.0.113.9, 70.41.3.18" })), "203.0.113.9", "the client is the first hop in x-forwarded-for");
  assert.equal(clientIp(request({})), "unknown", "and there is a documented fallback when no proxy set one");

  // CSRF. sameSite: "lax" covers the cross-site POST; it deliberately does not
  // cover a cross-site top-level GET, which is how /api/auth/google was
  // reachable from any page on the internet. That one sends no Origin at all.
  assert.equal(isSameOrigin(request({ origin: "https://evil.example", host: "sentilense.test" })), false, "a cross-origin POST is rejected");
  assert.equal(isSameOrigin(request({ origin: "http://sentilense.test", host: "sentilense.test" })), true, "a same-origin POST is allowed");
  assert.equal(isSameOrigin(request({ origin: "https://sentilense.test", host: "internal:8080", "x-forwarded-host": "sentilense.test" })), true, "behind a proxy the forwarded host is the real one");
  assert.equal(isSameOrigin(request({ "sec-fetch-site": "cross-site" })), false, "a cross-site navigation carries no Origin, so Sec-Fetch-Site is the only signal");
  assert.equal(isSameOrigin(request({ "sec-fetch-site": "same-origin" })), true);
  assert.equal(isSameOrigin(request({ "sec-fetch-site": "none" })), true, "typed into the address bar is the user's own doing");
  assert.equal(isSameOrigin(request({ "sec-fetch-site": "same-site" })), false, "a sibling subdomain is not us");
  assert.equal(isSameOrigin(request({})), true, "curl and the cron job send neither header and must keep working");

  // PASSWORD HASHES. The riskiest change in the set: the live users.json holds
  // `salt:hash` written with Node's implicit defaults, and if those stop
  // verifying nobody can sign in.
  const hashDir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-hash-"));
  const previousDataDir = process.env.DATA_DIR;
  const previousCost = process.env.SCRYPT_COST;
  process.env.DATA_DIR = hashDir;
  // Deliberately cheap. This pins the format and the upgrade, not the cost.
  process.env.SCRYPT_COST = "1024";
  try {
    const { scryptSync } = await import("node:crypto");
    const usersPath = path.join(hashDir, "users.json");
    const salt = "0123456789abcdef0123456789abcdef";
    const legacyHash = `${salt}:${scryptSync("legacy-password-1", salt, 64).toString("hex")}`;
    fs.writeFileSync(usersPath, JSON.stringify([{ email: "legacy@tishlyon.com", hash: legacyHash, role: "member" }]));

    const stored = () => {
      const users = JSON.parse(fs.readFileSync(usersPath, "utf8")) as { email: string; hash: string; passwordChangedAt?: number }[];
      const found = users.find((user) => user.email === "legacy@tishlyon.com");
      assert.ok(found, "the legacy account survives reconciliation");
      return found;
    };

    assert.equal(authenticate("legacy@tishlyon.com", "legacy-password-1")?.email, "legacy@tishlyon.com", "a salt:hash written before the parameters were recorded must still verify");
    assert.ok(stored().hash.startsWith("scrypt:1024:8:1:"), "and is transparently upgraded on that login, parameters recorded");
    assert.equal(stored().passwordChangedAt, undefined, "the upgrade must not stamp passwordChangedAt - the password did not change, so other sessions stay valid");
    assert.equal(authenticate("legacy@tishlyon.com", "legacy-password-1")?.email, "legacy@tishlyon.com", "the upgraded hash verifies the same password");
    assert.equal(authenticate("legacy@tishlyon.com", "legacy-password-2"), null, "and still refuses the wrong one");

    // Raising the cost must not invalidate anything already stored.
    process.env.SCRYPT_COST = "2048";
    assert.equal(authenticate("legacy@tishlyon.com", "legacy-password-1")?.email, "legacy@tishlyon.com", "a hash made at the previous cost still verifies");
    assert.ok(stored().hash.startsWith("scrypt:2048:8:1:"), "and is re-hashed at the new cost on that login");

    // A real reset does stamp it, which is what evicts a stolen cookie (S4).
    setPassword("legacy@tishlyon.com", "member-reset-pass");
    assert.ok(Number(stored().passwordChangedAt) > 0, "an actual password change stamps passwordChangedAt");
    assert.equal(authenticate("legacy@tishlyon.com", "member-reset-pass")?.email, "legacy@tishlyon.com");

    // S18: admins are peers, so one admin resetting another's password could
    // lock the owner out. ADMIN_PASSWORD is the rotation path for those.
    assert.throws(() => setPassword("hemant@wbj.team", "long-enough-pass"), /ADMIN_PASSWORD/, "an admin password cannot be reset through the members API");
    assert.equal(authenticate("hemant@wbj.team", "rotated-password")?.role, "admin", "and the refused reset left the admin password working");
  } finally {
    if (previousDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDataDir;
    if (previousCost === undefined) delete process.env.SCRYPT_COST; else process.env.SCRYPT_COST = previousCost;
    fs.rmSync(hashDir, { recursive: true, force: true });
  }

  // S12: ADMIN_PASSWORD used to sit in a module-level string for the process's
  // lifetime, inside the JSON the reconciliation memo compared. Only a digest
  // is needed to answer "same config as last time".
  const authSource = fs.readFileSync(path.join(process.cwd(), "src/lib/app-auth.ts"), "utf8");
  assert.ok(/createHash\("sha256"\)[\s\S]{0,200}ADMIN_PASSWORD/.test(authSource), "the reconciliation memo must digest the config, not retain the plaintext password");
}

// ---------------------------------------------------------------------------
// Seed application and suggestion targeting. Added after the live install was
// found still offering "Rhianna", "Federila" and "Rok" as new names when all
// three are already evidenced aliases in the shipped seed.
// ---------------------------------------------------------------------------

{
  const { aliasSuggestions } = await import("../src/lib/artists");

  // A suggestion must not depend on the order artists happen to be stored in.
  // "Rok" scores 0.67 against both "Rokas" and Brooke's alias "Brook", and the
  // strict > comparison let the earliest row win - so the same input answered
  // "Brooke" or "Rokas" depending purely on insertion order.
  const brooke = { name: "Brooke", aliases: ["Brook"], studios: [] };
  const rokas = { name: "Rokas", aliases: [], studios: [] };
  const rok = [{ name: "Rok", count: 1, studios: [], reviews: [] }];
  const forward = aliasSuggestions(rok as never, { artists: [brooke, rokas], blocked: [], distinctPairs: [], updatedAt: null });
  const reversed = aliasSuggestions(rok as never, { artists: [rokas, brooke], blocked: [], distinctPairs: [], updatedAt: null });
  assert.equal(forward[0].artist, reversed[0].artist, "the same roster in a different order must give the same answer");
  assert.equal(forward[0].artist, "Rokas", "and a prefix match beats an equal-scoring non-prefix");
  // The matched term has to travel with the suggestion. Telling the owner "Rok
  // looks like Brooke" when the string that matched was "Brook" asks them to
  // confirm a merge without showing what it was based on.
  assert.equal(forward[0].via, "Rokas");
  // Shared opening characters break a tie that nothing else can. "Rihanna"
  // scores 0.73 against BOTH "Hannah" and "Rianna" - same bigram overlap, same
  // length gap, neither a prefix of the other - so an alphabetical fallback
  // offered Hannah. Found by looking at the rendered panel, not by reading the
  // code. Rihanna shares "ri" with Rianna and nothing with Hannah.
  const bothWays = { artists: [{ name: "Hannah", aliases: [], studios: [] }, { name: "Rianna", aliases: [], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null };
  const rihanna = aliasSuggestions([{ name: "Rihanna", count: 1, studios: [], reviews: [] }] as never, bothWays);
  assert.equal(rihanna[0].artist, "Rianna", "a tie is broken on shared opening characters, not alphabetically");
  // And the same answer with the roster stored the other way round.
  const reversedPair = { ...bothWays, artists: [...bothWays.artists].reverse() };
  assert.equal(
    aliasSuggestions([{ name: "Rihanna", count: 1, studios: [], reviews: [] }] as never, reversedPair)[0].artist,
    "Rianna",
    "whichever order they are stored in",
  );

  const brookOnly = aliasSuggestions(rok as never, { artists: [brooke], blocked: [], distinctPairs: [], updatedAt: null });
  assert.equal(brookOnly[0].via, "Brook", "when an alias is what matched, the alias is what is reported");
  assert.equal(brookOnly[0].artist, "Brooke", "while the merge target stays the canonical name");
}

{
  // merge-seed must be additive, and it is exercised through the REAL function
  // rather than a copy of its logic. A replicated version drifted immediately -
  // the copy forgot the blocked check and reinstated a rejected name.
  const { mergeSeed, unevidencedTerms } = await import("../src/lib/artists");
  const stale = {
    artists: [
      { name: "Rianna", aliases: ["Rihanna"], studios: [] },
      { name: "Rokas", aliases: [], studios: [] },
      { name: "Marguerite", aliases: ["Maggie"], studios: ["Edinburgh"] },
    ],
    blocked: ["Paige"],
    distinctPairs: [],
    updatedAt: null,
  };

  const first = mergeSeed(stale);
  const merged = first.roster;

  const marg = merged.artists.find((a) => a.name === "Marguerite");
  assert.ok(marg, "an artist the owner added must survive the merge");
  assert.deepEqual(marg!.aliases, ["Maggie"], "with their aliases");
  assert.deepEqual(marg!.studios, ["Edinburgh"], "and their scoping - an imported scope would silently drop reviews");
  assert.deepEqual(merged.blocked, ["Paige"], "the rejected list is untouched");
  assert.ok(!merged.artists.some((a) => a.name === "Paige"), "and a rejected name is never reintroduced");
  assert.ok(first.skippedBlocked.includes("Paige"), "the skip is reported, not silent");
  assert.ok(merged.artists.some((a) => a.name === "Rokas" && a.aliases.includes("Rok")), "the seed's evidenced aliases are added");
  assert.ok(merged.artists.find((a) => a.name === "Rianna")!.aliases.includes("Rhianna"), "onto artists that already exist");
  assert.equal(stale.artists.length, 3, "the input roster is not mutated");

  // No term may end up owned by two artists: matchArtists tests every term
  // independently, so a shared term credits both people for one piercing.
  const owners = new Map<string, string>();
  for (const artist of merged.artists) {
    for (const term of [artist.name, ...artist.aliases]) {
      const key = term.toLowerCase();
      assert.ok(
        !owners.has(key) || owners.get(key) === artist.name,
        `merge-seed must not give "${term}" to both ${owners.get(key)} and ${artist.name}`,
      );
      owners.set(key, artist.name);
    }
  }

  // Applying it twice must change nothing the second time.
  const second = mergeSeed(merged);
  assert.deepEqual(second.addedArtists, [], "merge-seed is idempotent: no artists added twice");
  assert.deepEqual(second.addedAliases, [], "nor aliases");
  assert.equal(JSON.stringify(second.roster), JSON.stringify(merged), "and the roster is unchanged");

  // The fabricated aliases that are still on live rosters must be reportable.
  const dead = unevidencedTerms(
    { artists: [{ name: "Izzy", aliases: ["Izzie", "Issy"], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null },
    [{ text: "izzy was lovely" }],
  );
  assert.deepEqual(dead.map((d) => d.term).sort(), ["Issy", "Izzie"], "an alias in no review is flagged");
  assert.ok(!dead.some((d) => d.term === "Izzy"), "and one that does occur is not");
}

{
  // The owner's view defaults. "Priority" as a landing filter hides every 1- and
  // 2-star review, so the shipped default must not be it.
  assert.equal(DEFAULT_SETTINGS.view.defaultFilter, "All reviews", "the default landing view hides nothing");
  assert.ok(FILTERS.includes(DEFAULT_SETTINGS.view.defaultFilter as (typeof FILTERS)[number]));
  // A saved value outside the allowed set must fall back rather than break the
  // dashboard, and a blank number must not become NaN.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-view-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const { writeSettings, readSettings: read } = await import("../src/lib/settings");
    // A non-numeric or out-of-range window must fall back, not poison the
    // comparison. Note Number("") is 0, and 0 is a legitimate value here
    // meaning "all time" - so a blank is a choice, not a fault.
    writeSettings({ ...DEFAULT_SETTINGS, view: { defaultFilter: "Nonsense", defaultWindowDays: "soon" } } as never);
    const back = read();
    assert.equal(back.view.defaultFilter, "All reviews", "an unknown filter falls back");
    assert.equal(back.view.defaultWindowDays, 60, "and a non-numeric window falls back rather than becoming NaN");
    writeSettings({ ...DEFAULT_SETTINGS, view: { defaultFilter: "Priority", defaultWindowDays: -5 } } as never);
    assert.equal(read().view.defaultWindowDays, 60, "a negative window falls back");
    writeSettings({ ...DEFAULT_SETTINGS, view: { defaultFilter: "Priority", defaultWindowDays: 99999 } } as never);
    assert.equal(read().view.defaultWindowDays, 60, "and so does an absurd one");
    writeSettings({ ...DEFAULT_SETTINGS, view: { defaultFilter: "Negative", defaultWindowDays: 0 } } as never);
    assert.equal(read().view.defaultFilter, "Negative", "a real choice is kept");
    assert.equal(read().view.defaultWindowDays, 0, "and 0 means all time, not missing");
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// "They are two different people" - the third answer the duplicates panel was
// missing. Similarity is recomputed from the roster on every read, so without a
// stored verdict Holly/Molly was re-offered on every load, forever.
// ---------------------------------------------------------------------------

{
  const { confirmedDistinct, pairKey, writeRoster: write, readRoster: read } = await import("../src/lib/artists");

  const twoPeople = {
    artists: [
      { name: "Holly", aliases: [], studios: [] },
      { name: "Molly", aliases: [], studios: [] },
      { name: "Gemma", aliases: [], studios: [] },
      { name: "Jemma", aliases: [], studios: [] },
    ],
    blocked: [],
    distinctPairs: [],
    updatedAt: null,
  };

  // Both pairs score 0.75, so both are offered.
  const offered = duplicateSuggestions(twoPeople).map((p) => [p.a, p.b].sort().join("/"));
  assert.ok(offered.includes("Holly/Molly"), "a similar pair is offered");
  assert.ok(offered.includes("Gemma/Jemma"), "and so is the other");

  // Settle one. It must disappear, and ONLY it.
  const settled = { ...twoPeople, distinctPairs: [pairKey("Holly", "Molly")] };
  const after = duplicateSuggestions(settled).map((p) => [p.a, p.b].sort().join("/"));
  assert.ok(!after.includes("Holly/Molly"), "a pair settled as two people is not offered again");
  assert.ok(after.includes("Gemma/Jemma"), "and settling one pair does not silence another");

  // The verdict must not depend on which way round the pair was stored, or the
  // panel would re-offer it the moment the roster order changed.
  assert.equal(pairKey("Holly", "Molly"), pairKey("Molly", "Holly"), "the key is order-independent");
  assert.equal(pairKey(" holly ", "MOLLY"), pairKey("Molly", "Holly"), "and case- and space-insensitive");
  const reversed = { ...twoPeople, artists: [...twoPeople.artists].reverse(), distinctPairs: [pairKey("Molly", "Holly")] };
  assert.ok(
    !duplicateSuggestions(reversed).some((p) => [p.a, p.b].sort().join("/") === "Holly/Molly"),
    "reversing the roster does not re-open a settled pair",
  );

  // Settling must not change attribution: they are still two artists.
  assert.deepEqual(matchArtists("Holly was lovely", settled).sort(), ["Holly"]);
  assert.deepEqual(matchArtists("Molly was lovely", settled).sort(), ["Molly"]);

  // The decision has to be visible, or it is an invisible permanent choice.
  const shown = confirmedDistinct(settled);
  assert.equal(shown.length, 1);
  assert.deepEqual([shown[0].a, shown[0].b].sort(), ["Holly", "Molly"]);
  // ...and only while both names still exist. One removed makes it moot, and
  // offering an "undo" for a name that is gone would be nonsense.
  const oneGone = { ...settled, artists: settled.artists.filter((a) => a.name !== "Molly") };
  assert.deepEqual(confirmedDistinct(oneGone), [], "a pair is hidden once a name is gone");

  // Round-trip through the file, including a hand-edited or legacy shape.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-distinct-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    write(settled);
    assert.deepEqual(read().distinctPairs, [pairKey("Holly", "Molly")], "the verdict survives a write and read");

    // A roster file written before this field existed must not crash or
    // resurrect anything.
    fs.writeFileSync(path.join(dir, "artists.json"), JSON.stringify({ artists: [{ name: "Holly", aliases: [], studios: [] }], blocked: [] }));
    assert.deepEqual(read().distinctPairs, [], "a legacy file reads as no settled pairs");

    // A malformed entry is dropped rather than kept as a key that matches
    // nothing; a differently-cased one is normalised, not duplicated.
    fs.writeFileSync(path.join(dir, "artists.json"), JSON.stringify({
      artists: [{ name: "Holly", aliases: [], studios: [] }, { name: "Molly", aliases: [], studios: [] }],
      blocked: [],
      distinctPairs: ["Holly|Molly", "molly|holly", "nonsense-no-separator", 42, null],
    }));
    assert.deepEqual(read().distinctPairs, [pairKey("Holly", "Molly")], "malformed entries dropped, duplicates collapsed");
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Applying the seed must not re-open a settled pair.
  const { mergeSeed: merge } = await import("../src/lib/artists");
  assert.deepEqual(
    merge(settled).roster.distinctPairs,
    [pairKey("Holly", "Molly")],
    "merge-seed carries the verdict across",
  );
}

// ---------------------------------------------------------------------------
// Case-insensitive name matching. The owner's call, and the measurement agreed:
// the old blanket "ordinary-word names need a capital" rule cost Boo 2 of her
// 20 mentions and earned nothing on Jade, Holly or Brook.
// ---------------------------------------------------------------------------

{
  // R is scoped to an earlier block, so this one takes its own reference.
  const R = DEFAULT_ROSTER;
  const one = (text: string, roster: typeof R = R) => matchArtists(text, roster);

  // Both real Trafford reviews that used to attribute to nobody.
  assert.deepEqual(one("Had my ear pierced today with a great pierces called boo."), ["Boo"], "lower case still names the artist");
  assert.deepEqual(one("Thank you boo"), ["Boo"], "and so does a sign-off");
  assert.deepEqual(one("BOO was amazing"), ["Boo"], "as does all caps");
  assert.deepEqual(one("Boo was amazing"), ["Boo"]);

  // The switch that justifies the feature existing: "will" appears 59 times as
  // an ordinary word in the live corpus, so a hired Will needs the guard.
  const withWill = { ...R, artists: [...R.artists, { name: "Will", aliases: [], studios: [] }] };
  assert.deepEqual(matchArtists("I will be back soon", withWill), ["Will"], "off by default, an ordinary word matches");
  const guarded = { ...R, artists: [...R.artists, { name: "Will", aliases: [], studios: [], requireCapital: true }] };
  assert.deepEqual(matchArtists("I will be back soon", guarded), [], "the guard drops the ordinary word");
  assert.deepEqual(matchArtists("Will pierced my ear", guarded), ["Will"], "and keeps the real mention");

  // The guard belongs to the artist, so every spelling of them inherits it.
  const alias = { artists: [{ name: "Will", aliases: ["Willy"], studios: [], requireCapital: true }], blocked: [], distinctPairs: [], updatedAt: null };
  assert.deepEqual(matchArtists("willy did my helix", alias), [], "an alias inherits the guard");
  assert.deepEqual(matchArtists("Willy did my helix", alias), ["Will"]);

  // It must survive a write and read, and default to absent rather than false.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-cap-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const { writeRoster: write, readRoster: read } = await import("../src/lib/artists");
    write(guarded);
    assert.equal(read().artists.find((a) => a.name === "Will")?.requireCapital, true, "the guard round-trips");
    write({ ...R });
    assert.equal(read().artists.find((a) => a.name === "Boo")?.requireCapital, undefined, "and is absent, not false, when off");
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The hint is evidence, not a rule: it reports counts and changes nothing.
  const { ambiguousNames } = await import("../src/lib/artists");
  const hints = ambiguousNames(R, [{ text: "boo was lovely and Boo is great" }]);
  const boo = hints.find((h) => h.artist === "Boo");
  assert.equal(boo?.lower, 1, "lower-case occurrences are counted");
  assert.equal(boo?.capitalised, 1, "and so are capitalised ones");
  assert.equal(boo?.requireCapital, false, "with the current setting reported alongside");
}

// ---------------------------------------------------------------------------
// Function words are not people. The grammar proposes a capitalised word
// followed by a verb, and an English sentence very often starts with exactly
// that - so all six of these were offered to the owner as staff, from these
// real reviews, and had to be rejected by hand.
// ---------------------------------------------------------------------------

{
  const cases: Array<[string, string]> = [
    ["Never", "Never had this issue before, and I can guarantee it is because of the jewellery"],
    ["Have", "Have had most my piercings done at Tish Lyon Bluewater and all the staff are lovely"],
    ["Was", "Was made at ease at all times and every step discussed"],
    ["Which", "What an epic service - Boo put Elsie at instant ease. Which is everything!"],
    ["Who", "Rokas who was amazing! Who was so friendly and professional."],
    ["Our", "This visit made our whole day! Our piercer was lovely"],
  ];
  for (const [word, sentence] of cases) {
    assert.ok(!candidateNames(sentence).includes(word), `"${word}" must not be proposed as an artist`);
  }
  // The real name in that same sentence still has to come through.
  assert.ok(candidateNames(cases[3][1]).includes("Boo"), "suppressing a function word must not suppress the sentence");

  // A pronoun or auxiliary is never a name, in any position.
  for (const word of ["Our", "Their", "Your", "Whose", "Been", "Would", "Should", "Because", "Without", "Neither"]) {
    assert.ok(!candidateNames(`${word} was lovely`).includes(word), `${word} is a function word`);
  }

  // Words that ARE real first names must survive. They belong to the
  // per-artist capitalisation switch, not to a prohibition.
  for (const name of ["Grace", "Hope", "Joy", "May", "Faith", "Summer", "Rose", "Frank", "Iris"]) {
    assert.ok(candidateNames(`${name} was lovely`).includes(name), `${name} is a real first name and must stay proposable`);
  }

  // "Will" and "Would" are the exception, and it is measured rather than
  // assumed: all 18 capitalised occurrences of "Will" in the 465 real reviews
  // are the auxiliary verb - "Will definitely" x6, "Will be" x4, "Will deffo",
  // "Will recommend", "Will come", "Will go". Not one is a person. So discovery
  // does not propose it.
  assert.ok(!candidateNames("Will definitely be back").includes("Will"), "the auxiliary is not offered as staff");
  assert.ok(!candidateNames("Will was lovely").includes("Will"), "and discovery cannot tell the two apart, so it stays quiet");

  // And a compound must be screened segment by segment.
  assert.ok(!candidateNames("Our-Team was lovely").includes("Our-Team"), "a compound with a function-word segment is rejected");

  // Suppression only silences SUGGESTIONS. Hiring a Will must still be
  // possible, or a real person becomes unreachable - which is the whole class
  // of bug this audit started from.
  const hired = { artists: [{ name: "Will", aliases: [], studios: [], requireCapital: true }], blocked: [], distinctPairs: [], updatedAt: null };
  assert.deepEqual(matchArtists("Will pierced my helix", hired), ["Will"], "a manually added Will still matches");
  assert.deepEqual(matchArtists("I will be back", hired), [], "and his guard keeps the verb out");
}

// ---------------------------------------------------------------------------
// The pending-decision counts behind the sidebar badge. The panel could not
// prompt anyone to open it: the suggestion count lived inside the modal, and
// one-mention names were hidden behind a toggle on top of that, so a real
// artist could sit unconfirmed indefinitely with nothing on screen saying so.
// ---------------------------------------------------------------------------

{
  const reviews = [
    // Twice-named, so it shows at the default threshold.
    { text: "Marguerite was lovely", studio: "Liverpool" },
    { text: "pierced by Marguerite today", studio: "Liverpool" },
    // Named once, so the panel hides it until the toggle is on.
    { text: "Ottoline was lovely", studio: "Trafford" },
  ];
  const empty = { artists: [], blocked: [], distinctPairs: [], updatedAt: null };

  const atTwo = discoverArtists(reviews, empty, 2);
  const atOne = discoverArtists(reviews, empty, 1);
  assert.deepEqual(atTwo.map((s) => s.name), ["Marguerite"], "two mentions shows by default");
  assert.deepEqual(atOne.map((s) => s.name).sort(), ["Marguerite", "Ottoline"], "one mention needs the toggle");

  // The badge's arithmetic. mentionedOnce is a subtraction, so it has to equal
  // the number of suggestions that really do have a single mention - otherwise
  // the badge would either double-count or hide the very names it exists for.
  const mentionedOnce = atOne.length - atTwo.length;
  assert.equal(mentionedOnce, atOne.filter((s) => s.count === 1).length, "mentionedOnce counts exactly the single-mention names");
  assert.equal(mentionedOnce, 1);
  assert.equal(atTwo.length + mentionedOnce, atOne.length, "and the two figures reconcile");

  // Confirming a name must take it off the badge.
  const confirmed = { ...empty, artists: [{ name: "Ottoline", aliases: [], studios: [] }] };
  assert.equal(discoverArtists(reviews, confirmed, 1).length, 1, "a confirmed name stops being pending");
  // So must rejecting one.
  const rejected = { ...empty, blocked: ["Ottoline"] };
  assert.equal(discoverArtists(reviews, rejected, 1).length, 1, "and so does a rejected one");
  // Both handled, nothing left.
  const both = { artists: [{ name: "Marguerite", aliases: [], studios: [] }], blocked: ["Ottoline"], distinctPairs: [], updatedAt: null };
  assert.equal(discoverArtists(reviews, both, 1).length, 0, "with every name decided, the badge is empty");
}

// ---------------------------------------------------------------------------
// The seed-merge dry run. The button used to be offered unconditionally, so
// once the seed had been applied it sat there saying nothing and doing nothing
// when pressed - a dead control, which is the defect class this audit removes.
// ---------------------------------------------------------------------------

{
  const { mergeSeed: merge } = await import("../src/lib/artists");
  const stale = {
    artists: [{ name: "Gemma", aliases: [], studios: [] }, { name: "Rianna", aliases: [], studios: [] }],
    blocked: [],
    distinctPairs: [],
    updatedAt: null,
  };

  // A dry run must report something to do, and must not have done it.
  const dry = merge(stale);
  assert.ok(dry.addedArtists.length > 0, "a stale roster has artists to gain");
  assert.ok(dry.addedAliases.length > 0, "and spellings");
  assert.equal(stale.artists.length, 2, "and the dry run must not mutate the roster it inspected");

  // Once applied, the same dry run must report nothing - that is what lets the
  // button hide itself rather than lie about having work to do.
  const after = merge(stale).roster;
  const second = merge(after);
  assert.deepEqual(second.addedArtists, [], "nothing left to add");
  assert.deepEqual(second.addedAliases, [], "nor to alias");

  // A rejected name must not make the button reappear forever: the seed keeps
  // proposing it, so a naive count would never reach zero and the control would
  // sit there permanently offering a change it will never make.
  const withBlock = { ...after, blocked: ["Paige"], artists: after.artists.filter((a) => a.name !== "Paige") };
  const third = merge(withBlock);
  assert.deepEqual(third.addedArtists, [], "a blocked name is not counted as pending work");
  assert.ok(third.skippedBlocked.includes("Paige"), "it is reported as skipped instead");
}

// --- derived fields survive a sync ---------------------------------------------
// `artists` is never written to the volume; it is attached on the way out. While
// only /api/data did that, a sync handed the dashboard its whole review list with
// the field missing, so Priority (rating 5 AND an artist named) and every artist
// panel read zero until the next page load. Both routes go through deriveReviews
// now, and this is what stops one of them drifting off it again.
{
  const roster = readRoster();
  const named = roster.artists[0]?.name;
  assert.ok(named, "the roster ships with at least one artist to test against");

  const raw: StoredReview[] = [{
    ...review("derive-1", "2026-07-02T10:00:00.000Z", `${named} was brilliant, so gentle.`),
    rating: 5,
  }];
  assert.equal(raw[0].artists, undefined, "the stored shape carries no artists field");

  const derived = deriveReviews(raw);
  assert.deepEqual(derived[0].artists, [named], "deriveReviews attaches the roster match");
  assert.ok(Array.isArray(derived[0].topics), "and topics");
  assert.ok(derived[0].sentiment, "and sentiment");

  // The exact predicate the Priority filter uses, against both shapes.
  const priority = (r: StoredReview) => r.rating === 5 && (r.artists || []).length > 0;
  assert.equal(priority(raw[0]), false, "raw sync payload would show Priority 0 - the reported bug");
  assert.equal(priority(derived[0]), true, "derived payload counts it");

  // Deriving must not mutate what the caller holds, or the object handed to
  // writeWorkspace would gain a field the volume is not meant to keep.
  assert.equal(raw[0].artists, undefined, "the input is left untouched");
}

// --- no sync response hands back a raw workspace --------------------------------
// The first fix for this only covered persist(), which runs when a sync actually
// brings something back. The steady state - "nothing new in the window" - returns
// `{ ...before }` at status 200 on its own line, so the most common sync of all
// still handed the dashboard reviews with no `artists` and zeroed Priority and
// every artist panel until the next page load.
//
// Counting the spreads rather than testing one path on purpose: the defect is
// that the route has several exits and only some of them derive. Every exit that
// returns a workspace must go through syncBody().
{
  const routeSource = fs.readFileSync(new URL("../src/app/api/sync/route.ts", import.meta.url), "utf8");
  const rawSpreads = [...routeSource.matchAll(/\{\s*\.\.\.(before|stored|readWorkspace\(\))/g)];
  assert.equal(
    rawSpreads.length,
    0,
    `every sync exit must wrap its workspace in syncBody(); found ${rawSpreads.length} raw spread(s): ${rawSpreads.map((m) => m[1]).join(", ")}`,
  );
  assert.ok(/function syncBody</.test(routeSource), "syncBody() is the single place that derives");
  assert.ok(routeSource.includes("body: syncBody(payload)"), "persist() returns through it too");
  // The assignment order is the whole guarantee: `reviews` last, so neither
  // spread can put the raw array back.
  assert.match(
    routeSource,
    /return \{ \.\.\.workspace, \.\.\.extra, reviews: deriveReviews\(workspace\.reviews\) \};/,
    "syncBody assigns reviews after both spreads",
  );
}

// --- owner replies are captured, and only when there is one --------------------
{
  const item = (extra: Record<string, unknown>) => ({
    reviewId: "r-" + JSON.stringify(extra).length,
    reviewerName: "Test Person",
    text: "Lovely studio.",
    stars: 5,
    publishedAtDate: "2026-07-01T10:00:00.000Z",
    placeId: OXFORD,
    title: "Oxford Street",
    ...extra,
  });

  const mapped = mapItems([["Oxford Street", OXFORD]], [
    item({ responseFromOwnerText: "  Thanks so much, see you soon!  ", responseFromOwnerDate: "2026-07-02T09:00:00.000Z" }),
    item({ responseFromOwnerText: null }),
    item({ responseFromOwnerText: "   " }),
    item({}),
  ] as never);

  const withReply = mapped.reviews.filter((review) => review.replyText !== undefined);
  assert.equal(withReply.length, 1, "only the real reply is stored");
  assert.equal(withReply[0].replyText, "Thanks so much, see you soon!", "and it is trimmed");
  assert.equal(withReply[0].replyDate, "2026-07-02T09:00:00.000Z", "with its date");

  // null, whitespace and absent all have to read as "not replied", because the
  // UI decides between "View reply" and "Reply suggestion" on this field alone.
  for (const review of mapped.reviews.filter((r) => r.replyText === undefined)) {
    assert.equal("replyText" in review, false, "no empty replyText key is written");
  }
}

// --- the house voice is measured, never assumed --------------------------------
{
  const replied = (id: string, rating: number, author: string, text: string, reply: string): StoredReview => ({
    ...review(id, "2026-07-01T10:00:00.000Z", text),
    rating,
    author,
    replyText: reply,
  });

  // An empty corpus must report unknowns as null, not as zero: "they never use
  // emoji" and "we have no idea" are different claims, and styleBrief turns a
  // rate of 0 into an instruction.
  const empty = replyStyle([]);
  assert.equal(empty.sampleSize, 0, "nothing measured");
  assert.equal(empty.medianWords, null, "length unknown, not zero");
  assert.equal(empty.emojiRate, null, "emoji use unknown, not zero");
  assert.equal(empty.thanksEarlyRate, null, "and so is how they open");
  assert.deepEqual(empty.signOffs, [], "no sign-off to copy");
  assert.deepEqual(empty.contactAddresses, [], "and no address to hand out");
  assert.deepEqual(empty.examples, [], "and no examples to copy");
  assert.match(styleBrief(empty), /No previous replies/, "the brief says so plainly");

  const corpus = [
    replied("s1", 5, "Jane Wright", "Hannah was brilliant", "Hi Jane,\n\nThank you for the lovely review! Hannah will be delighted.\n\nTish Team"),
    replied("s2", 5, "Amber Hemphill", "Izzy was so kind", "Hi Amber,\n\nThanks for the kind words! We will pass them to Izzy.\n\nTish Team"),
    replied("s3", 1, "Noha D", "Long wait and rude staff", "Hi Noha,\n\nThank you for telling us. That is not our standard - please email support@tishlyon.com so we can look into it.\n\nTish Team"),
  ];
  // artists is derived on read, so supply it the way the route does.
  const withArtists = corpus.map((r, i) => ({ ...r, artists: i === 0 ? ["Hannah"] : i === 1 ? ["Izzy"] : [] }));

  const style = replyStyle(withArtists);
  assert.equal(style.sampleSize, 3, "counts only replied reviews");
  // Thanks is measured AFTER the greeting line. Anchored at the very start it
  // scored 0% against the real corpus, where the greeting is always its own
  // line, and the brief then told the model not to thank the reviewer at all.
  assert.equal(style.thanksEarlyRate, 1, "thanks is found past the greeting");
  assert.equal(style.greetsOnOwnLineRate, 1, "the greeting is its own line");
  assert.equal(style.namesReviewerRate, 1, "all three use the first name");
  assert.equal(style.signsOffRate, 1, "all three sign off as the team");
  assert.deepEqual(style.signOffs, ["Tish Team"], "and the literal wording is handed over, not described");
  assert.equal(style.emojiRate, 0, "none use emoji");
  assert.equal(style.medianParagraphs, 3, "greeting, body, sign-off");
  // The address the studio gives out is extracted, never invented - and the
  // trailing full stop of the sentence is not part of it.
  assert.deepEqual(style.contactAddresses, ["support@tishlyon.com"], "one address, no trailing stop");
  // Only the two reviews that name a piercer can answer this, and both do, so
  // the rate is 1 - not 0.67, which is what counting the 1-star would give.
  assert.equal(style.namesArtistRate, 1, "the unnamed review is excluded, not failed");

  // A one-star draft should be shown one-star replies first.
  const forOneStar = replyStyle(withArtists, 1, 1);
  assert.equal(forOneStar.examples[0].rating, 1, "examples are picked closest in rating");
  const forFiveStar = replyStyle(withArtists, 5, 1);
  assert.equal(forFiveStar.examples[0].rating, 5, "and the other way for five");

  const brief = styleBrief(style);
  assert.match(brief, /Thank them for the review in the first sentence/, "a rate of 1 becomes an instruction");
  assert.match(brief, /[Nn]ever use emoji/, "a rate of 0 becomes the opposite one");
  assert.match(brief, /"Tish Team"/, "the sign-off is quoted verbatim");
  assert.match(brief, /support@tishlyon\.com/, "and so is the address");
  assert.doesNotMatch(brief, /undefined|null|NaN/, "and nothing leaks a missing measurement");
}

// --- the reply filter stays out of the studio-level insights ------------------
// matchesCriteria lives inside the component and cannot be imported, so this is
// a source check like the sync-exit one. It exists because adding replyState to
// the shared predicate silently coupled two panels that had deliberately opted
// out of every other feed filter: the sentiment donut and the topic bars pass
// filter/topic/artist/rating and their own window precisely so the feed's view
// cannot move them, and they could not opt out of a field that did not exist.
{
  const dashboard = fs.readFileSync(new URL("../src/components/dashboard.tsx", import.meta.url), "utf8");

  // Every call that nulls out the feed's filters must also null out this one.
  const decoupled = [...dashboard.matchAll(/matchesCriteria\(review, \{[^}]*artist: "",[^}]*\}/g)].map((m) => m[0]);
  assert.ok(decoupled.length >= 2, `expected the decoupled insight panels, found ${decoupled.length}`);
  for (const call of decoupled) {
    assert.match(call, /replyState: "all"/, `an insight panel inherits the reply filter: ${call.slice(0, 90)}`);
  }

  // The feed's own list must NOT opt out, or the toggle would do nothing.
  assert.match(dashboard, /const reviewSource = useMemo\(\(\) => dataReviews\.filter\(\(review\) => matchesCriteria\(review, \{\}\)\)/,
    "the feed list inherits every active filter, the reply state included");

  // Each side of the control counts with its own state, so the number on a side
  // is exactly what pressing that side shows.
  for (const state of ["replied", "all", "needs"]) {
    assert.ok(dashboard.includes(`replyState: "${state}" }`), `the ${state} side counts itself`);
  }

  // Ordered left-to-right as the control reads: answered, everything, outstanding.
  const order = [...dashboard.matchAll(/value: "(replied|all|needs)"/g)].map((m) => m[1]);
  assert.deepEqual(order.slice(0, 3), ["replied", "all", "needs"], "left is replied, middle is all, right is needs");
}

// --- the reply link goes somewhere an owner can actually reply -----------------
// The draft panel used to link to the review's own /maps/reviews/data=... URL,
// which is the public view and has no reply control for anyone, owner included.
// Probed on 04 Sep 2026: search.google.com/local/reviews?placeid=... is a 404,
// so there is no per-review reply deeplink to use instead - the owner has to
// land on a reviews surface. These assert we send them to one.
{
  assert.equal(GOOGLE_BUSINESS_REVIEWS, "https://business.google.com/reviews",
    "Google's documented reviews screen, per support.google.com/business/answer/3474050");

  const oxford = ownerReplyUrl("Tish Lyon", "Oxford Street");
  assert.ok(oxford.startsWith("https://www.google.com/search?q="), "a Google search, which is what renders the owner panel");
  assert.match(oxford, /Tish\+Lyon\+Oxford\+Street|Tish%20Lyon%20Oxford%20Street/, "scoped to the business and the branch");
  // Never the public review URL, which is the whole bug.
  assert.doesNotMatch(oxford, /\/maps\/reviews\//, "never the public review view");

  // The all-studios pseudo-branch is not a place, so it must not be searched for.
  assert.doesNotMatch(ownerReplyUrl("Tish Lyon", "All studios"), /All(\+|%20)studios/, "the pseudo-branch is dropped");
  // A missing business name still produces a usable link rather than "undefined".
  assert.doesNotMatch(ownerReplyUrl(undefined, "Liverpool"), /undefined/, "no undefined in the query");

  // Anything the query carries has to be encoded, or an ampersand in a branch
  // name would truncate the search.
  assert.doesNotMatch(ownerReplyUrl("Tish Lyon & Co", "Bluewater"), /&(?!.*=)/, "the ampersand is encoded, not a second param");

  // The place id is read out of the stored maps URL because PLACE_IDS is
  // server-only and this runs in the browser.
  const maps = "https://www.google.com/maps/search/?api=1&query=Tish%20Lyon&query_place_id=ChIJk12yPTwbdkgRg8YQ9H7woZI";
  assert.equal(placeIdFrom(maps), "ChIJk12yPTwbdkgRg8YQ9H7woZI", "the place id is recovered");
  assert.equal(placeIdFrom(undefined), "", "and absent input gives an empty string, not a crash");
  assert.equal(placeIdFrom("https://www.google.com/maps/place/x"), "", "so does a URL without one");
}

// --- the owner's reviews panel link is cleaned, not trusted --------------------
// The owner pastes an address-bar URL and every other member clicks the result,
// so this is a trust boundary. Only Google's search page with exactly the
// #mpd=~<id>/customers/reviews fragment survives, and only q is kept.
{
  const pasted = "https://www.google.com/search?q=tish+lyon+oxford+street&rlz=1C1GCEA_en-GBGB1196GB1197&oq=&gs_lcrp=EgZjaHJvbWUqBggAEEUYOzIGCAAQRRg7&sourceid=chrome&source=chrome.ob&ie=UTF-8#mpd=~14265374027253885370/customers/reviews";
  const clean = cleanReviewPanelUrl(pasted);
  assert.equal(clean, "https://www.google.com/search?q=tish+lyon+oxford+street#mpd=~14265374027253885370/customers/reviews",
    "tracking parameters stripped, q and the fragment kept");
  assert.equal(reviewPanelId(clean), "14265374027253885370", "the panel id reads back out");

  // Everything that must be refused. Each is a way the link could be turned into
  // something other than the owner's own reviews panel.
  const refused = {
    "not google": "https://evil.example/search?q=x#mpd=~1234567/customers/reviews",
    "http, not https": "http://www.google.com/search?q=x#mpd=~1234567/customers/reviews",
    "maps, not search": "https://www.google.com/maps/search?q=x#mpd=~1234567/customers/reviews",
    "no fragment": "https://www.google.com/search?q=x",
    "wrong fragment": "https://www.google.com/search?q=x#lrd=0x0:0x92a1f07ef410c683,1,,,",
    "fragment with a path payload": "https://www.google.com/search?q=x#mpd=~1234567/customers/reviews/../admin",
    "non-numeric id": "https://www.google.com/search?q=x#mpd=~abc/customers/reviews",
    "no query": "https://www.google.com/search#mpd=~1234567/customers/reviews",
    "not a url": "open google and click reviews",
    "empty": "",
  };
  for (const [why, value] of Object.entries(refused)) {
    assert.equal(cleanReviewPanelUrl(value), "", `refused: ${why}`);
  }

  // The button prefers the stored panel and falls back to a search without one.
  const withPanel = ownerReplyUrl("Tish Lyon", "Oxford Street", clean);
  assert.equal(withPanel, clean, "a saved panel wins");
  const without = ownerReplyUrl("Tish Lyon", "Oxford Street", "");
  assert.ok(without.startsWith("https://www.google.com/search?q=") && !without.includes("#mpd"), "no panel means the plain search");
  // A stored value that would not survive cleaning is ignored, not clicked.
  assert.equal(ownerReplyUrl("Tish Lyon", "Oxford Street", "https://evil.example/#mpd=~1/customers/reviews"), without,
    "a bad stored value falls back rather than being used");

  // The seed ships the owner's five and every one of them is already clean.
  const seeded = readSettings().reviewPanels;
  assert.equal(Object.keys(seeded).length, 5, "five branches seeded");
  for (const [studio, url] of Object.entries(seeded)) {
    assert.equal(cleanReviewPanelUrl(url), url, `${studio}: the seed is stored in cleaned form`);
    assert.ok(reviewPanelId(url).length >= 15, `${studio}: carries a panel id`);
  }
}

// --- the reply sign-off is pinned, and beats the examples ---------------------
// Measured on the live corpus: 153 replies close on "Team Tish" and 143 on
// "Tish Team", plus one "Tish Lyon Team" and one "Tish Tam" typo. There is no
// commonest wording to derive, so handing the model all four made it pick at
// random. The owner chose one; these assert the prompt says so unambiguously.
{
  const signed = (reply: string): StoredReview => ({
    ...review("so-" + reply.length, "2026-07-01T10:00:00.000Z", "Lovely, thank you."),
    author: "Test Person",
    replyText: "Hi Test,\n\nThank you.\n\n" + reply,
  });
  // A corpus that closes on the wording the owner did NOT pick, so a brief that
  // merely echoed the measurement would fail this.
  const corpus = [signed("Team Tish"), signed("Team Tish"), signed("Team Tish")];
  const style = replyStyle(corpus);
  assert.equal(style.signsOffRate, 1, "the corpus does sign off");
  assert.deepEqual(style.signOffs, ["Team Tish"], "and it measures the wording it actually uses");

  const pinned = styleBrief(style, "Tish Team");
  assert.match(pinned, /exactly "Tish Team"/, "the chosen wording is stated exactly");
  // The examples in the prompt will contradict it, and a few-shot example beats
  // a bare instruction, so the brief has to say to ignore them.
  assert.match(pinned, /Ignore that and use "Tish Team"/, "and the examples are explicitly overridden");
  assert.doesNotMatch(pinned, /one of: "Team Tish"/, "the measured alternatives are no longer offered");

  // Empty means go back to measuring, which is what it did before the setting.
  const measured = styleBrief(style, "");
  assert.match(measured, /exactly one of: "Team Tish"/, "empty falls back to the measurement");
  assert.doesNotMatch(measured, /Ignore that/, "and then has nothing to override");
  // Undefined behaves the same as empty, so an older caller does not change.
  assert.equal(styleBrief(style), measured, "omitting the argument matches passing empty");

  // Whitespace is not a choice.
  assert.equal(styleBrief(style, "   "), measured, "a blank sign-off is not a pin");

  // The shipped default is the wording the owner asked for.
  assert.equal(readSettings().replySignOff, "Tish Team", "shipped default is the owner's choice");
  assert.ok(!/[\r\n]/.test(readSettings().replySignOff), "and it is a single line - it becomes one prompt line");
}

// --- the paste-and-render boundary, four fixes that each had a real failure ----
// Every case here was reproduced before it was fixed, not imagined.
{
  // 1. placeIdFrom threw URIError on a malformed %-escape. It is read from
  // stored data, and readWorkspace's catch returns an EMPTY workspace, which
  // persist() would then merge into and write back - so one bad character in
  // one stored URL could have emptied the corpus.
  assert.equal(
    placeIdFrom("https://www.google.com/maps/search/?query=X&query_place_id=%E0%A4%A"),
    "",
    "a malformed escape returns empty instead of throwing",
  );
  assert.equal(placeIdFrom("https://www.google.com/maps/search/?query_place_id=ChIJ%2Dabc"), "ChIJ-abc", "a valid escape still decodes");
  assert.equal(placeIdFrom(undefined), "", "and absent input is still empty");

  // 2. ownerReplyUrl returned its argument verbatim. Reproduced: userinfo, a
  // non-443 port and a mixed-case host all came back unchanged into a link
  // other signed-in members click.
  const panel = "https://www.google.com/search?q=tish+lyon+oxford+street#mpd=~14265374027253885370/customers/reviews";
  assert.equal(ownerReplyUrl("Tish Lyon", "Oxford Street", panel), panel, "an already-clean panel URL is unchanged");
  for (const hostile of [
    "https://user:pass@www.google.com/search?q=a#mpd=~1234567890/customers/reviews",
    "https://www.google.com:8443/search?q=a#mpd=~1234567890/customers/reviews",
    "https://WWW.GOOGLE.COM/search?q=a#mpd=~1234567890/customers/reviews",
  ]) {
    const got = ownerReplyUrl("Tish Lyon", "Oxford Street", hostile);
    assert.notEqual(got, hostile, `not returned verbatim: ${hostile.slice(0, 46)}`);
    assert.ok(
      got === cleanReviewPanelUrl(hostile) || got.startsWith("https://www.google.com/search?q="),
      "either the cleaned value or the plain search fallback",
    );
  }
  // Idempotence is what keeps this from changing a good value.
  assert.equal(cleanReviewPanelUrl(cleanReviewPanelUrl(panel)), cleanReviewPanelUrl(panel), "cleaning twice matches cleaning once");

  // 3. A whitespace-only place id passed the filter and reached a run that
  // bills per review returned.
  const priorPlaceIds = process.env.PLACE_IDS;
  try {
    process.env.PLACE_IDS = JSON.stringify({ Good: " ChIJgood ", Blank: "   ", Empty: "" });
    const ids = branchPlaceIds();
    assert.deepEqual(ids, [["Good", "ChIJgood"]], "trimmed, and blank ids dropped");
  } finally {
    // Restored: this file used to leave PLACE_IDS clobbered for later checks.
    if (priorPlaceIds === undefined) delete process.env.PLACE_IDS;
    else process.env.PLACE_IDS = priorPlaceIds;
  }

  // 4. GoogleLink rendered review.reviewUrl straight into an href. The guard
  // lives in the component, so this asserts the source carries it - the same
  // shape of check used for the sync exits.
  const dash = fs.readFileSync(new URL("../src/components/dashboard.tsx", import.meta.url), "utf8");
  const guard = dash.slice(dash.indexOf("function GoogleLink"), dash.indexOf("function GoogleLink") + 700);
  assert.ok(guard.includes("google[.][a-z.]{2,6}"), "GoogleLink checks the scheme and host before rendering an href");
  assert.doesNotMatch(dash, /const href = review\.reviewUrl \|\| review\.googleMapsUrl;/,
    "and the unguarded version is gone");
}

// --- owner-added studios ------------------------------------------------------
// The blocker this feature had: branchPlaceIds() read PLACE_IDS and nothing in
// the repo wrote it, so a pasted place id would have been stored and then
// ignored by every paid path - the actor's attribution map, the Places
// fallback and the spend projection all read that one function.
{
  const priorPlaceIds = process.env.PLACE_IDS;
  try {
    process.env.PLACE_IDS = JSON.stringify({ Liverpool: "ChIJseedLiverpool" });
    const settings = readSettings();
    settings.placeIds = { Manchester: "ChIJownerManchester", Liverpool: "ChIJownerWins" };
    settings.tones = { Manchester: "green" };
    writeSettings(settings);

    const merged = new Map(branchPlaceIds());
    assert.equal(merged.get("Manchester"), "ChIJownerManchester", "an owner studio reaches branchPlaceIds");
    assert.equal(merged.get("Liverpool"), "ChIJownerWins", "and overrides the env seed on a name collision");
    assert.equal(toneFor("Manchester"), "green", "its assigned colour is used");
    assert.equal(branchName("Tish Lyon Manchester, 12 Foo St"), "Manchester", "Google's title normalises to it");

    // Longest name first. The old version scanned insertion order and returned
    // the first substring hit, which was safe only because the five seed names
    // happen not to be prefixes of one another.
    const shadow = readSettings();
    shadow.tones = { Oxford: "blue", "Oxford Street": "coral" };
    writeSettings(shadow);
    assert.equal(branchName("Tish Lyon Oxford Street"), "Oxford Street", "a shorter name cannot shadow a longer one");

    // A malformed env var must not take the owner's studios with it.
    process.env.PLACE_IDS = "{not json";
    assert.ok(branchPlaceIds().length > 0, "owner studios survive a malformed PLACE_IDS");
  } finally {
    if (priorPlaceIds === undefined) delete process.env.PLACE_IDS;
    else process.env.PLACE_IDS = priorPlaceIds;
  }
}

// --- the two pastes are validated, not trusted --------------------------------
{
  // Not a ChIJ-and-27 rule: Google's own page shows GhIJ prefixes and says ids
  // "vary in length with no maximum specified".
  for (const valid of ["ChIJk12yPTwbdkgRg8YQ9H7woZI", "GhIJQWDl0CIeQUARxks3icF8U8A", "ChIJ-abc_DEF123"]) {
    assert.equal(cleanPlaceId(valid), valid, `${valid.slice(0, 12)} is accepted`);
  }
  // The panel id from the OTHER paste is all digits. Pasting the two the wrong
  // way round is the likeliest mistake, so a digit-leading value is refused.
  for (const panelId of ["14265374027253885370", "11500655240131191667", "125564005710316940"]) {
    assert.equal(cleanPlaceId(panelId), "", `the panel id ${panelId.slice(0, 8)} is not a place id`);
  }
  for (const bad of ["", "   ", "ChIJ", "ChIJ abc", "ChIJ/../etc", "javascript:alert(1)", "a".repeat(400)]) {
    assert.equal(cleanPlaceId(bad), "", `refused: ${JSON.stringify(bad.slice(0, 18))}`);
  }

  // The name pre-fill, measured against the owner's five real panel URLs.
  const panels: Array<[string, string]> = [
    ["Oxford Street", "https://www.google.com/search?q=tish+lyon+oxford+street#mpd=~14265374027253885370/customers/reviews"],
    ["Liverpool", "https://www.google.com/search?q=tish+lyon+liverpool+reviews#mpd=~987164437302004449/customers/reviews"],
    ["Bluewater", "https://www.google.com/search?q=tish+lyon+bluewater#mpd=~125564005710316940/customers/reviews"],
    ["Edinburgh", "https://www.google.com/search?q=tish+lyon+edinburgh+reviews#mpd=~262438405673005558/customers/reviews"],
  ];
  for (const [expected, url] of panels) {
    assert.equal(branchNameFromPanelUrl(url), expected, `${expected} derives from its panel URL`);
  }
  // The fifth is the honest exception: the owner searched for the centre, so
  // the guess is "Trafford Centre" against a stored "Trafford". Recorded here
  // so the editable field is not mistaken for a formality.
  assert.equal(
    branchNameFromPanelUrl("https://www.google.com/search?q=tish+lyon+trafford+centre+reviews#mpd=~11500655240131191667/customers/reviews"),
    "Trafford Centre",
    "and one of the five needs an edit",
  );
  assert.equal(branchNameFromPanelUrl("not a url"), "", "rubbish gives nothing to pre-fill");
}

// --- a new studio's own words are not offered as staff ------------------------
{
  // NEVER_AN_ARTIST hardcodes the five original towns. A studio added from
  // Settings brought its own, and they were proposed as piercers.
  const words = branchWords(["Manchester Arndale", "St Davids"]);
  assert.ok(words.has("manchester") && words.has("arndale") && words.has("davids"), "branch words are collected");
  assert.ok(!words.has("st"), "two-letter fragments are not, or every initial would be blocked");

  assert.ok(candidateNames("Arndale was lovely").includes("Arndale"), "unknown to the seed list, so proposed today");
  assert.ok(!candidateNames("Arndale was lovely", words).includes("Arndale"), "and refused once it is a branch word");
  // The guard must not suppress real names that happen to be in the sentence.
  assert.ok(candidateNames("Izzy was lovely", words).includes("Izzy"), "a real piercer is still proposed");
}

// --- the colours a studio may be assigned -------------------------------------
{
  assert.ok(ASSIGNABLE_TONES.length > 0, "there is something to assign");
  for (const tone of ASSIGNABLE_TONES) assert.ok(TONES.includes(tone), `${tone} is a tone globals.css has a rule for`);
  assert.ok(!ASSIGNABLE_TONES.includes("all"), "the grey everything-row dot is never handed to a branch");

  // Stored tones are re-cleaned on read, so a hand-edited settings.json cannot
  // put an arbitrary string into a CSS class.
  const settings = readSettings();
  settings.tones = { Real: "green", Bogus: "'; drop", Empty: "" };
  writeSettings(settings);
  const back = readSettings().tones;
  assert.equal(back.Real, "green", "a valid tone survives");
  assert.equal(back.Bogus, undefined, "an invalid one is dropped, not rendered as a class");
  assert.equal(back.Empty, undefined, "and so is an empty one");
}

// --- a studio the owner added survives a sync ---------------------------------
{
  // loadData merged base + `extra`; syncReviews rebuilt from the base list
  // only, so an added studio appeared on page load and vanished on the next
  // sync. Source-checked, because the merge lives in the component.
  const dash = fs.readFileSync(new URL("../src/components/dashboard.tsx", import.meta.url), "utf8");
  // Both merges spread `extra` AND pass the configured studios through
  // withConfigured, so a branch the base list does not know survives a page
  // load and a sync alike.
  const wrapped = [...dash.matchAll(/setLocationList\(withConfigured\(\[\.\.\.merged, \.\.\.extra\]/g)];
  assert.equal(wrapped.length, 2, "both location merges keep branches the base list does not know");
  assert.doesNotMatch(dash, /setLocationList\(merged\)/, "and neither rebuilds from the base list alone");
  assert.match(dash, /function withConfigured\(/, "the helper that adds never-synced studios exists");
}

// --- artist ranking, shared by the panel and /api/mentions -----------------
// Money rides on these numbers (the payroll bonus tool pays per 5-star review),
// so the counting rules and the London day boundaries are pinned here.
{
  const named = (id: string, dateISO: string, artists: string[], rating = 5, studio = "Liverpool"): StoredReview =>
    ({ ...review(id, dateISO), artists, rating, studio });
  const may = dayRange("2026-05-01", "2026-05-31");
  const sample: StoredReview[] = [
    named("a", "2026-05-10T10:00:00Z", ["Izzy", "Izzy", "Boo"]), // names Izzy twice: counts once
    named("b", "2026-05-31T22:59:59Z", ["Izzy"], 4), // 23:59:59 BST on 31 May: in
    named("c", "2026-05-31T23:00:00Z", ["Izzy"]), // 00:00 BST on 1 June: out
    named("d", "2026-04-30T23:00:00Z", ["Boo"]), // 00:00 BST on 1 May: in
    named("e", "2026-04-30T22:59:59Z", ["Boo"]), // 23:59:59 BST on 30 April: out
    { ...named("f", "2026-05-10T10:00:00Z", ["Boo"]), dateISO: undefined }, // undated: never hidden
    named("g", "2026-05-15T10:00:00Z", ["Boo"], 5, "Trafford"),
  ];
  const ranking = rankArtists(sample, may);
  const izzy = ranking.rows.find((row) => row.artist === "Izzy");
  const boo = ranking.rows.find((row) => row.artist === "Boo");
  assert.ok(izzy && boo);
  assert.equal(izzy.count, 2, "one review counts once per artist; the inclusive end takes 23:59:59 BST");
  assert.deepEqual(izzy.stars, [{ stars: 5, count: 1 }, { stars: 4, count: 1 }], "descending stars, empty levels omitted");
  assert.equal(starsAt(izzy, 5), 1);
  assert.equal(starsAt(izzy, 3), 0, "absent level reads as 0");
  assert.equal(boo.count, 4, "a, d (00:00 BST on 1 May), f (undated), g");
  assert.equal(ranking.rows[0].artist, "Boo", "sorted by count, descending");
  assert.deepEqual([ranking.artists, ranking.mentions], [2, 6]);
  assert.equal(rankArtists(sample, may, "Trafford").mentions, 1, "studio scope keeps one branch");
  assert.deepEqual(dayRange("2026-05-31", "2026-05-01"), may, "swapped ends normalise before resolving");
  assert.deepEqual(dayRange("", ""), { from: 0, to: OPEN_END }, "no dates is an open range");
  assert.equal(dayRange("2026-05-01", "").to, OPEN_END);
  // The panel must use the shared function, not a private copy of it.
  const dash = fs.readFileSync(new URL("../src/components/dashboard.tsx", import.meta.url), "utf8");
  assert.match(dash, /rankArtists\(dataReviews, rankRange, activeStudio\)/, "the panel ranks through lib/mentions");
  assert.doesNotMatch(dash, /function inWindow\(/, "no second copy of the window rule in the component");
}

// --- payroll calculation (v0.2.0) ---------------------------------------------
// Money. The maths is pinned against the real May and August 2026 Shopify
// exports; the mapping rules are what stop an unmapped or doubly-claimed artist
// being paid silently; the roster carries the Shopify spellings.
{
  const { COMMISSION_RATE, applyMappingDecisions, computeBonuses, mappingFromRoster, normaliseName, round2, suggestMapping } = await import("../src/lib/bonus");
  const { csvCell, parseCsv, parseCsvRows, toCsv } = await import("../src/lib/csv");
  const { BONUS_COLUMNS, FINAL_WAGE_COLUMN, applyBonuses, parseWage } = await import("../src/lib/payroll");
  const { INFLUENCER_CODE, influencerDiscountsQuery, normaliseRows, posNetSalesQuery, staffAmounts } = await import("../src/lib/shopify");
  const { daySpan, isDay } = await import("../src/lib/day");
  const { MAX_RATE, cleanPayroll, cleanRate } = await import("../src/lib/settings");

  const amounts = (pairs: [string, number][]) => pairs.map(([name, amount]) => ({ name, amount }));

  // Rounding: half-up at the penny, per component.
  assert.equal(COMMISSION_RATE, 0.01);
  assert.equal(round2(25692.68 * COMMISSION_RATE), 256.93);
  assert.equal(round2(1815 * COMMISSION_RATE), 18.15);
  assert.equal(round2(1.005), 1.01, "half-up at the penny, not banker's rounding");

  // POS Commission - NET SALES.csv (Aug 2026) and Influencer Sales by Staff Member - May 2026, verbatim.
  const POS: [string, number][] = [
    ["Valentina Traversa", 25692.68], ["Courtney Foster", 18098.34], ["Brooke Poole", 16279.72], ["Hannah Rees", 15642.62],
    ["Mia Georgiou", 15438.75], ["Stephanie Young", 14984.22], ["Fiona McCabe", 14938.09], ["Shannon Tilley", 12940.49],
    ["Yumi Codner", 12345.58], ["Rokas Bagdonas", 12228.56], ["Gemma Thomson", 11995.32], ["Boo Prestwich", 11312.08],
    ["Federica Castagnanova", 11103.69], ["Inka Mattsson", 10487.13], ["Paige Southworth", 10118.27], ["Isabelle Barnes", 10046.31],
    ["Jo Drysdale", 9434.94], ["Rianna Ngombe", 8456.33], ["Jessica Elsey", 6886.4], ["Mary-Ann Dalton", 3808.52],
    ["Amber Mitchell", 3431.23], ["Portia Legge", 2711.39], ["Jamie Huston", 2604.17], ["Summer Simpson", 2543.3],
    ["Charlotte Clutterbuck", 2385.99], ["Amber Greasley", 1684.35], ["Tyler Serjeant", 695.85], ["Eryn Comer", 50.41],
    ["Natasha Lyons", 25], ["Hannah Davis", 25],
  ];
  const INFLUENCER: [string, number][] = [
    ["Beatrice Sguazzin", -330], ["Mia Georgiou", -350], ["Stephanie Young", -755],
    ["Valentina Traversa", -1815], ["Federica Castagnanova", -1920], ["Hannah Rees", -2945],
  ];
  const whole = computeBonuses({ pos: amounts(POS), influencer: amounts(INFLUENCER), mentions: [], mapping: {}, ratePerMention: 10 });
  assert.equal(whole.rows.length, 31, "30 POS staff plus Beatrice, who appears only in the influencer report");
  assert.equal(whole.totals.netSales, 268394.73);
  assert.equal(whole.totals.discounts, 8115);
  // Paid per person, so the total is the sum of per-row pennies. One per cent of
  // the grand total is 2p more; the per-person figure is the one a payroll clerk
  // can check line by line.
  assert.equal(whole.totals.posBonus, 2683.93);
  assert.equal(round2(whole.totals.netSales * COMMISSION_RATE), 2683.95);
  assert.equal(whole.totals.influencerBonus, 81.15);
  assert.equal(whole.rows[0].staff, "Valentina Traversa", "sorted by total, descending");
  assert.equal(whole.unmapped.length, 31, "with no mapping every staff member is flagged; nobody is silently zeroed");

  // Mapping, mentions, warnings.
  const pick = (row: { posBonus: number; influencerBonus: number; reviewBonus: number; total: number } | undefined) => row && { pos: row.posBonus, inf: row.influencerBonus, review: row.reviewBonus, total: row.total };
  const mapped = computeBonuses({
    pos: amounts([["Valentina Traversa", 25692.68], ["Hannah Rees", 15642.62], ["Hannah Davis", 25], ["Isabelle Barnes", 10046.31], ["Courtney Foster", 18098.34]]),
    influencer: amounts([["Valentina Traversa", -1815], ["Hannah Rees", -2945], ["Beatrice Sguazzin", -330]]),
    mentions: [{ artist: "Valentina", fiveStar: 2 }, { artist: "Hannah", fiveStar: 3 }, { artist: "Izzy", fiveStar: 23 }, { artist: "Beatrice", fiveStar: 4 }, { artist: "Boo", fiveStar: 5 }, { artist: "Jade", fiveStar: 0 }],
    mapping: { "Valentina Traversa": "Valentina", "Hannah Rees": "Hannah", "Hannah Davis": null, "Isabelle Barnes": "Izzy", "Beatrice Sguazzin": "Beatrice" },
    ratePerMention: 10,
  });
  const row = (name: string) => mapped.rows.find((entry) => entry.staff === name);
  assert.deepEqual(pick(row("Valentina Traversa")), { pos: 256.93, inf: 18.15, review: 20, total: 295.08 });
  assert.deepEqual(pick(row("Hannah Rees")), { pos: 156.43, inf: 29.45, review: 30, total: 215.88 });
  assert.deepEqual(pick(row("Hannah Davis")), { pos: 0.25, inf: 0, review: 0, total: 0.25 }, "a null decision pays no review bonus and raises no flag");
  assert.deepEqual(pick(row("Isabelle Barnes")), { pos: 100.46, inf: 0, review: 230, total: 330.46 }, "Izzy's 23 reviews reach Isabelle through the mapping");
  assert.deepEqual(pick(row("Beatrice Sguazzin")), { pos: 0, inf: 3.3, review: 40, total: 43.3 });
  assert.deepEqual(mapped.unmapped, ["Courtney Foster"], "an undecided mapping is flagged; a null decision is not");
  assert.deepEqual(mapped.unassigned.map((mention) => mention.artist), ["Boo"], "five-star mentions nobody claims are listed; Jade with 0 is not");
  assert.ok(mapped.warnings.some((warning) => warning.includes("Boo (5)")));
  const duplicated = computeBonuses({ pos: amounts([["Hannah Rees", 100], ["Hannah Davis", 100]]), influencer: [], mentions: [{ artist: "Hannah", fiveStar: 3 }], mapping: { "Hannah Rees": "Hannah", "Hannah Davis": "Hannah" }, ratePerMention: 10 });
  assert.deepEqual(duplicated.rows.map((entry) => entry.reviewBonus), [0, 0], "two staff on one artist pays neither until fixed");
  assert.equal(duplicated.warnings.filter((warning) => warning.includes("mapped to")).length, 1, "one warning for the pair, not one each");
  const negative = computeBonuses({ pos: amounts([["Eryn Comer", -120.5]]), influencer: [], mentions: [], mapping: { "Eryn Comer": null }, ratePerMention: 10 });
  assert.equal(negative.rows[0].posBonus, 0, "refunds exceeding sales never becomes a deduction");
  assert.ok(negative.warnings.some((warning) => warning.includes("negative")));
  const spelt = computeBonuses({ pos: amounts([["Mia  Georgiou", 100]]), influencer: amounts([["mia georgiou", -50]]), mentions: [], mapping: { "Mia Georgiou": null }, ratePerMention: 0 });
  assert.equal(spelt.rows.length, 1, "case and doubled spaces are the same person");
  assert.equal(normaliseName("  Mia   GEORGIOU "), "mia georgiou");

  // The mapping is read off the roster, and suggestions know the aliases.
  const rosterLite = [
    { name: "Izzy", aliases: ["Isabelle"], studios: [], shopifyNames: ["Isabelle Barnes"] },
    { name: "Hannah", aliases: [], studios: [], shopifyNames: ["Hannah Rees"] },
    { name: "Gemma", aliases: [], studios: [] },
    { name: "Jemma", aliases: [], studios: [] },
    { name: "Boo", aliases: [], studios: [] },
  ];
  assert.deepEqual(mappingFromRoster(rosterLite, ["Hannah Davis"]), { "Isabelle Barnes": "Izzy", "Hannah Rees": "Hannah", "Hannah Davis": null });
  assert.deepEqual(
    suggestMapping(["Isabelle Barnes", "Hannah Rees", "Hannah Davis", "Gemma Thomson", "Boo Prestwich"], rosterLite),
    { "Isabelle Barnes": "Izzy", "Gemma Thomson": "Gemma", "Boo Prestwich": "Boo" },
    "an alias makes Isabelle Barnes suggestable; a shared first name (Hannah) stays for a human",
  );
  const moved = applyMappingDecisions(rosterLite, ["Hannah Davis"], { "Isabelle Barnes": "Boo", "Front Desk": null, "Hannah Davis": "", "Nobody Here": "Ghost" });
  assert.deepEqual(moved.artists.find((artist) => artist.name === "Boo")?.shopifyNames, ["Isabelle Barnes"], "a Shopify name moves to the chosen artist");
  assert.equal("shopifyNames" in (moved.artists.find((artist) => artist.name === "Izzy") ?? {}), false, "and leaves the previous owner, with no empty array left behind");
  assert.deepEqual(moved.noArtist, ["Front Desk"], "a null decision joins the no-artist list; an empty decision forgets Hannah Davis");
  assert.deepEqual(moved.unknownArtists, ["Ghost"], "a decision naming an artist who is not on the roster is reported, not invented");
  assert.deepEqual(rosterLite.find((artist) => artist.name === "Izzy")?.shopifyNames, ["Isabelle Barnes"], "the input roster is not mutated");

  // Roster and settings round-trips keep the payroll fields, and old files read as defaults.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-payroll-"));
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    try {
      writeRoster({ artists: [{ name: "Izzy", aliases: ["Isabelle"], studios: [], shopifyNames: [" Isabelle Barnes ", "Isabelle Barnes", ""] }, { name: "Boo", aliases: [], studios: [] }], blocked: [], distinctPairs: [], updatedAt: null });
      const back = readRoster();
      assert.deepEqual(back.artists[0].shopifyNames, ["Isabelle Barnes"], "trimmed and de-duplicated on read");
      assert.equal("shopifyNames" in back.artists[1], false, "an artist without Shopify names reads back without the key");
      for (const artist of DEFAULT_ROSTER.artists) assert.equal("shopifyNames" in artist, false, "the seed never claims a Shopify spelling");

      assert.deepEqual(readSettings().payroll, DEFAULT_SETTINGS.payroll, "no file: the defaults, with no rate");
      const settings = readSettings();
      settings.payroll = { ratePerMention: 12.345, noArtist: ["Front Desk", " front  desk ", "Manager"], columns: { name: " Employee ", wages: "Net Pay" } };
      writeSettings(settings);
      assert.deepEqual(readSettings().payroll, { ratePerMention: 12.35, noArtist: ["Front Desk", "Manager"], columns: { name: "Employee", wages: "Net Pay" } }, "pence, de-duplicated names, trimmed columns");
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ topics: [], rewardShortlist: [] }));
      assert.deepEqual(readSettings().payroll, DEFAULT_SETTINGS.payroll, "a settings.json written before v0.2.0 reads with default payroll settings");
    } finally {
      if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.equal(cleanRate("7.5"), 7.5, "a form-field string is accepted");
  assert.equal(cleanRate(-1), null);
  assert.equal(cleanRate(MAX_RATE + 1), null, "a rate that would pay thousands per review is refused as a typo");
  assert.equal(cleanPayroll({ ratePerMention: "abc" }).ratePerMention, null);

  // CSV, RFC 4180.
  const text = "\uFEFFEmployee,Dept,Net Pay\r\n\"Rees, Hannah\",\"Studio \"\"North\"\"\",\"1,500.00\"\r\nMia Georgiou,Studio,1200\n\"Multi\nLine\",X,1\r\n\r\n";
  const table = parseCsv(text);
  assert.deepEqual(table.header, ["Employee", "Dept", "Net Pay"], "the BOM is stripped");
  assert.deepEqual(table.rows[0], ["Rees, Hannah", 'Studio "North"', "1,500.00"]);
  assert.deepEqual(table.rows[2], ["Multi\nLine", "X", "1"], "a newline inside quotes stays in the cell");
  assert.equal(table.rows.length, 3, "blank trailing lines are not rows");
  assert.deepEqual(parseCsvRows(toCsv([table.header, ...table.rows])), [table.header, ...table.rows], "the round trip is lossless");
  assert.equal(csvCell('a "b"'), '"a ""b"""');
  assert.equal(toCsv([["a", "b"]]), "a,b\r\n", "CRLF, the payroll-tool dialect");
  // Downloads carry the UTF-8 byte-order mark, or Excel on Windows shows "£" as "Â£" (first real payroll export, 09 Sep 2026).
  const { withBom } = await import("../src/lib/download");
  assert.equal(withBom("a,b"), "\uFEFFa,b", "the mark is added once");
  assert.equal(withBom("\uFEFFa,b"), "\uFEFFa,b", "and never doubled");
  assert.deepEqual(parseCsvRows(withBom(toCsv([["Rate"], ["£13.50"]]))), [["Rate"], ["£13.50"]], "a downloaded file re-uploads clean: the mark is stripped and the £ survives");

  // Applying bonuses to a payroll file.
  const bonuses = computeBonuses({
    pos: amounts([["Hannah Rees", 15642.62], ["Mia Georgiou", 15438.75], ["Tyler Serjeant", 695.85]]),
    influencer: amounts([["Hannah Rees", -2945]]),
    mentions: [{ artist: "Hannah", fiveStar: 3 }],
    mapping: { "Hannah Rees": "Hannah", "Mia Georgiou": null, "Tyler Serjeant": null },
    ratePerMention: 10,
  }).rows;
  const payrollFile = { header: ["Employee", "Dept", "Net Pay"], rows: [["Rees, Hannah", "Trafford", "1,500.00"], ["MIA GEORGIOU", "Liverpool", "£1200"], ["Someone Else", "Head office", "900"], ["Broken Wage", "X", "n/a"]] };
  const out = applyBonuses(payrollFile, "Employee", "Net Pay", bonuses);
  assert.deepEqual(out.header, ["Employee", "Dept", "Net Pay", ...BONUS_COLUMNS, FINAL_WAGE_COLUMN]);
  assert.deepEqual(out.rows[0], ["Rees, Hannah", "Trafford", "1,500.00", "156.43", "29.45", "30.00", "215.88", "1715.88"], "Last, First matches First Last; originals untouched");
  assert.deepEqual(out.rows[1].slice(3), ["154.39", "0.00", "0.00", "154.39", "1354.39"], "capitals and a £ sign still match and parse");
  assert.deepEqual(out.rows[3].slice(3), ["0.00", "0.00", "0.00", "0.00", ""], "an unreadable wage leaves the final wage blank rather than inventing one");
  assert.deepEqual(out.missing, ["Tyler Serjeant"], "a bonus with no payroll row is money at risk and is named");
  assert.equal(out.rows.length, payrollFile.rows.length, "row count preserved");
  assert.equal(round2(out.rows.reduce((sum, cells) => sum + Number(cells[6]), 0)), 370.27, "the Total bonus column sums to the matched bonuses");
  assert.equal(parseWage("£1,500.00"), 1500);
  assert.ok(Number.isNaN(parseWage("n/a")));

  // Template mode: the owner's payroll sheet already carries Commission,
  // Influencer and Review columns (09 Sep 2026). They are filled in place, the
  // wages column moves by the same amount, nothing is appended, and a totals row
  // is only rewritten when it provably equalled the column sum.
  const TEMPLATE_HEADER = ["Emp No", "Name", "Rate", "Total Basic Pay", "Bonus", "Commission", "Influencer", "Review", "Total Gross", "Notes (Payrise, sick pay dates, starter/leaver, other)"];
  const template = {
    header: TEMPLATE_HEADER,
    rows: [
      ["43", "Hannah Rees", "£13.50", "1,500.00", "", "", "", "", "1500.00", "starter"],
      ["44", "MIA GEORGIOU", "£12.00", "1,200.00", "", "5.00", "", "", "1205.00", ""],
      ["45", "Someone Else", "£11.00", "900.00", "", "", "", "", "900.00", ""],
      ["46", "Tyler Serjeant", "£11.00", "n/a", "", "", "", "", "n/a", ""],
      ["", "", "", "", "", "", "", "", "3605.00", ""],
    ],
  };
  const filled = applyBonuses(template, "Name", "Total Gross", bonuses);
  assert.equal(filled.mode, "template");
  assert.deepEqual(filled.header, TEMPLATE_HEADER, "nothing is appended when the sheet has the three columns");
  assert.deepEqual(filled.rows[0], ["43", "Hannah Rees", "£13.50", "1,500.00", "", "156.43", "29.45", "30.00", "1715.88", "starter"], "POS 1% -> Commission, Influencer 1% -> Influencer, Review bonus -> Review, Total Gross up by the total");
  assert.deepEqual(filled.rows[1], ["44", "MIA GEORGIOU", "£12.00", "1,200.00", "", "154.39", "0.00", "0.00", "1354.39", ""], "a pre-filled commission is replaced, never added twice: 1205 - 5 + 154.39");
  assert.deepEqual(filled.rows[2], template.rows[2], "a payroll row with no bonus is left byte-identical");
  assert.deepEqual(filled.rows[3], ["46", "Tyler Serjeant", "£11.00", "n/a", "", "6.96", "0.00", "0.00", "n/a", ""], "an unreadable wage still gets its bonus cells, and the wage cell is left alone");
  assert.deepEqual(filled.badWages, ["Tyler Serjeant"]);
  assert.deepEqual(filled.rows[4], ["", "", "", "", "", "", "", "", "3970.27", ""], "the totals row equalled the column sum before, so it is the new sum after: 1715.88 + 1354.39 + 900");
  assert.equal(filled.footerUpdated, true);
  assert.deepEqual(filled.changedColumns, [5, 6, 7, 8], "only the three bonus columns and the wages column are ever written");
  assert.equal(filled.matched, 3);
  assert.deepEqual(filled.unmatchedPayroll, ["Someone Else", ""]);
  const staleFooter = applyBonuses({ header: TEMPLATE_HEADER, rows: [template.rows[0], ["", "", "", "", "", "", "", "", "9999.00", ""]] }, "Name", "Total Gross", bonuses);
  assert.deepEqual(staleFooter.rows[1], ["", "", "", "", "", "", "", "", "9999.00", ""], "a totals row that did not equal the sum is not guessed at");
  assert.equal(staleFooter.footerUpdated, false);
  const looseHeader = applyBonuses({ header: ["Name", " commission ", "INFLUENCER", "Review\n", "Total Gross"], rows: [["Hannah Rees", "", "", "", "100"]] }, "Name", "Total Gross", bonuses);
  assert.equal(looseHeader.mode, "template", "column names match ignoring case and surrounding whitespace");
  assert.deepEqual(looseHeader.rows[0], ["Hannah Rees", "156.43", "29.45", "30.00", "315.88"]);
  assert.equal(out.mode, "append", "a sheet without the three columns keeps the appended-columns behaviour");
  // Total Gross is the SUM of the paid columns when the sheet has them, never the
  // old Total Gross moved by the bonus: a row copied from another employee's
  // carries a Total Gross that was never true for this person (Hemant, 09 Sep 2026).
  const copied = applyBonuses(
    {
      header: ["Name", "Total Basic Pay", "Bonus", "Commission", "Influencer", "Review", "Total Holiday Pay Gross", "Statutory Sick Days", "Travel Allowance", "Total Gross"],
      rows: [
        ["Hannah Rees", "£2,022.57", "", "", "", "", "£0.00", "", "", "£2,036.36"],
        ["Mia Georgiou", "1,200.00", "50.00", "5.00", "", "", "", "3", "25.00", "1280.00"],
        ["Someone Else", "900.00", "", "", "", "", "", "", "", "900.00"],
      ],
    },
    "Name",
    "Total Gross",
    bonuses,
  );
  assert.equal(copied.grossFormula, "sum");
  assert.deepEqual(copied.rows[0], ["Hannah Rees", "£2,022.57", "", "156.43", "29.45", "30.00", "£0.00", "", "", "2238.45"], "2022.57 + 0 + 156.43 + 29.45 + 30.00 + 0 + 0 - not the stale 2036.36 plus the bonuses");
  assert.deepEqual(copied.rows[1], ["Mia Georgiou", "1,200.00", "50.00", "154.39", "0.00", "0.00", "", "3", "25.00", "1429.39"], "Bonus and Travel Allowance are paid and added; Statutory Sick Days is a count and is not: 1200 + 50 + 154.39 + 25");
  assert.deepEqual(copied.rows[2], ["Someone Else", "900.00", "", "", "", "", "", "", "", "900.00"], "no bonus, nothing written");
  // Salary: an hourly row has Rate x Hours in Total Basic Pay and a blank Salary
  // (Amber: 13.50 x 149.82 = 2,022.57); a salaried row carries Salary instead.
  // Basic pay is Total Basic Pay when it holds a number, otherwise Salary - never both.
  const salaried = applyBonuses(
    { header: ["Name", "Salary", "Total Basic Pay", "Commission", "Influencer", "Review", "Total Gross"], rows: [
      ["Hannah Rees", "2,500.00", "", "", "", "", ""],
      ["Mia Georgiou", "2,500.00", "1,200.00", "", "", "", "1200.00"],
    ] },
    "Name",
    "Total Gross",
    bonuses,
  );
  assert.deepEqual(salaried.rows[0], ["Hannah Rees", "2,500.00", "", "156.43", "29.45", "30.00", "2715.88"], "blank Total Basic Pay: Salary is the basic pay, 2500 + 215.88");
  assert.deepEqual(salaried.rows[1], ["Mia Georgiou", "2,500.00", "1,200.00", "154.39", "0.00", "0.00", "1354.39"], "both present: Total Basic Pay wins and Salary is not added on top");
  assert.equal(filled.grossFormula, "sum", "the owner's sheet has Total Basic Pay, so it sums");
  assert.equal(looseHeader.grossFormula, "delta", "a sheet with the three bonus columns but no Total Basic Pay can only move the wages column by the bonus");
  assert.equal(out.grossFormula, null, "append mode has no Total Gross to recompute");

  // The ShopifyQL that is sent, and the response shapes accepted.
  assert.equal(
    posNetSalesQuery("2026-05-01", "2026-05-31"),
    "FROM sales\nSHOW net_sales\nWHERE sales_channel = 'Point of Sale' AND assisting_staff_member_name IS NOT NULL\nGROUP BY assisting_staff_member_name\nSINCE 2026-05-01 UNTIL 2026-05-31\nORDER BY net_sales DESC\nLIMIT 1000",
  );
  assert.match(influencerDiscountsQuery("2026-05-01", "2026-05-31"), /WHERE discount_code CONTAINS 'influencer100'\nGROUP BY staff_member_name\nSINCE 2026-05-01 UNTIL 2026-05-31/);
  assert.equal(INFLUENCER_CODE, "influencer100");
  assert.throws(() => posNetSalesQuery("2026-05-01' OR 1=1", "2026-05-31"), /yyyy-mm-dd/, "nothing but a real date can be interpolated");
  assert.equal(isDay("2026-02-31"), false);
  assert.equal(daySpan("2026-05-01", "2026-05-31"), 31);
  const columns = [{ name: "staff_member_name", dataType: "STRING", displayName: "Staff" }, { name: "discounts", dataType: "MONEY", displayName: "Discounts" }];
  const asObjects = normaliseRows({ columns, rows: [{ staff_member_name: "Hannah Rees", discounts: "-2945.000" }, { staff_member_name: null, discounts: "-12.5" }] });
  assert.deepEqual(normaliseRows({ columns, rows: [["Hannah Rees", "-2945.000"], [null, "-12.5"]] }), asObjects, "array rows are zipped with the columns");
  assert.deepEqual(staffAmounts(asObjects, "staff_member_name", "discounts"), { rows: [{ name: "Hannah Rees", amount: -2945 }], unattributed: -12.5 }, "a null name is summed apart, not dropped");
  assert.throws(() => staffAmounts({ columns, rows: [{ staff_member_name: "X", discounts: "n/a" }] }, "staff_member_name", "discounts"), /non-numeric/);

  // Surface: the section is admin-gated in the nav, and the HTTP mentions feed is gone.
  const dash = fs.readFileSync(new URL("../src/components/dashboard.tsx", import.meta.url), "utf8");
  assert.ok(dash.includes('{user.role === "admin" && <button className={`nav-item ${activeSection === "payroll"'), "the payroll nav entry exists only for admins");
  assert.ok(dash.indexOf('activeSection === "payroll"') < dash.indexOf('activeSection === "overview" ? "active"'), "and sits at the top of the nav");
  assert.equal(fs.existsSync(new URL("../src/app/api/mentions/route.ts", import.meta.url)), false, "GET /api/mentions retired: no consumer once mentions are counted in-process (OWASP API9:2023)");
}

// --- who may sync (v0.2.1) --------------------------------------------------
// The owner opened Sync now to every member on 09 Sep 2026. Pinned at source
// level, like the location-merge check above, because the gate lives in a route
// handler that the self-check cannot call without a running server.
{
  const sync = fs.readFileSync(new URL("../src/app/api/sync/route.ts", import.meta.url), "utf8");
  assert.ok(sync.includes('if (cron !== "ok" && !user)'), "a session or the cron secret is enough to sync");
  assert.ok(!sync.includes('user?.role !== "admin"'), "no admin-only gate is left on the sync route");
  assert.ok(!sync.includes("memberRefresh"), "the branch-only carve-out for members is gone");
  // The money guards are still there - opening the button must not have removed them.
  assert.ok(sync.includes("checkGate("), "the budget/pause/interval gate is still consulted");
  assert.ok(sync.includes("paidRunInFlight"), "one paid run at a time still holds");
}

console.log("selfcheck OK");
