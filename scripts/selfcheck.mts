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
import { mapItems } from "../src/lib/apify";
import { matchesCustomTopic, sentimentFor, sentimentSignals, topicsFor } from "../src/lib/review-classify";
import { checkGate, emptyLedger, estimatedCost, monthKey, readLedger, recordRun, reviewsStartDate, writeLedger } from "../src/lib/sync-budget";
import { formatDate, monthKeyFor, zoneOffsetMs, zonedDayEnd, zonedDayStart } from "../src/lib/time";
import { DEFAULT_ROSTER, candidateNames, discoverArtists, duplicateSuggestions, matchArtists, studioBreakdown } from "../src/lib/artists";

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
assert.equal(matchesCustomTopic("The booking system was easy.", "booking system"), true);
assert.equal(matchesCustomTopic("Rebooking was easy.", "booking"), false, "custom topics are whole-word");
assert.equal(matchesCustomTopic("anything", ""), false);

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
  assert.equal(estimatedCost(1000), 0.4, "default cost is $0.40 per 1k reviews");
  assert.equal(estimatedCost(477), 0.1908, "the whole Tish Lyon backfill is about 19 cents");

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
  assert.deepEqual(one("the jade coloured stud was pretty"), [], "lower-case ordinary word is not the artist Jade");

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
  const unscopedOnly = { artists: [{ name: "Boo", aliases: [], studios: [] }], blocked: [], updatedAt: null };
  for (const studio of ["Trafford", "Liverpool", "Bluewater", "Oxford Street", "Edinburgh"]) {
    assert.deepEqual(matchArtists("Boo was great", unscopedOnly, studio), ["Boo"], `unscoped artist counts at ${studio}`);
  }

  // The breakdown reports where a name appears and flags multi-studio names as a
  // hint, without changing what matches.
  const usage = studioBreakdown([
    { text: "Izzy was lovely", studio: "Liverpool" },
    { text: "Izzy did my helix", studio: "Trafford" },
    { text: "Paige was lovely", studio: "Trafford" },
  ], { artists: [{ name: "Izzy", aliases: [], studios: [] }, { name: "Paige", aliases: [], studios: [] }], blocked: [], updatedAt: null });
  const izzy = usage.find((u) => u.name === "Izzy");
  assert.equal(izzy?.multiStudio, true, "two studios is flagged as worth a look");
  assert.deepEqual(izzy?.studios.map((x) => x.studio).sort(), ["Liverpool", "Trafford"]);
  assert.equal(usage.find((u) => u.name === "Paige")?.multiStudio, false, "one studio is not flagged");

  // Similarity ranks, it does not decide identity: Holly and Molly are different
  // people and must only ever be offered as a suggestion.
  const pairs = duplicateSuggestions(R);
  assert.equal(pairs.some((p) => [p.a, p.b].sort().join("/") === "Gemma/Jemma"), true, "a similar pair is surfaced for confirmation");
  assert.deepEqual(one("Gemma was great"), ["Gemma"], "and never auto-merged");
  assert.deepEqual(one("Jemma was great"), ["Jemma"], "both stay separate until someone says otherwise");
  // Every suggested pair must still be two distinct roster entries; a suggestion
  // that had already been applied would mean similarity decided identity.
  for (const pair of pairs) {
    assert.notEqual(pair.a, pair.b);
    assert.equal(one(`${pair.a} was great`).length, 1);
  }
}

console.log("selfcheck OK");
