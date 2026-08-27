// Run: npm run check
// Covers the logic that silently loses data if it breaks: source precedence,
// review de-duplication, and Apify payload mapping.
import assert from "node:assert/strict";
import { canReplace, mergeReviews, sourceRank } from "../src/lib/store";
import type { StoredReview } from "../src/lib/store";
import { branchMapsUrls, branchName, formatDate, initialsFor, toneFor } from "../src/lib/branches";
import { duplicateUrl, mapItems } from "../src/lib/apify";
import { sentimentFor } from "../src/lib/review-classify";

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

process.env.BRANCH_MAPS_URLS = "{not json";
assert.deepEqual(branchMapsUrls(), [], "malformed config must degrade, not throw");
process.env.BRANCH_MAPS_URLS = JSON.stringify({ Liverpool: "https://maps.google.com/?cid=1", Trafford: "" });
assert.deepEqual(branchMapsUrls(), [["Liverpool", "https://maps.google.com/?cid=1"]], "blank URLs are dropped");

// --- sentiment ---------------------------------------------------------------
// Real Tish Lyon reviews that the old keyword-only classifier called Neutral.
assert.equal(sentimentFor("I felt so calm throughout. The piercing itself wasn't painful and I would definitely be back.", 5), "Positive");
assert.equal(sentimentFor("She explained everything clearly and never made us feel rushed, which really helped me stay calm.", 5), "Positive");
assert.equal(sentimentFor("They show you the most expensive jewellery first. That aside, it was in no way a bad experience.", 5), "Positive");

// Low ratings stay negative whatever the wording.
assert.equal(sentimentFor("Lovely staff and a beautiful clean studio.", 1), "Negative");
assert.equal(sentimentFor("Lovely staff and a beautiful clean studio.", 2), "Negative");

// 4 stars is a good review unless the body is all complaint.
assert.equal(sentimentFor("Rude and slow, waited far too long.", 4), "Neutral");
assert.equal(sentimentFor("Great piercer, though I waited a while.", 4), "Positive");

// 3 stars has no verdict of its own, so the text decides.
assert.equal(sentimentFor("Rude and slow, waited far too long.", 3), "Negative");
assert.equal(sentimentFor("Lovely and professional but I waited ages.", 3), "Neutral");
assert.equal(sentimentFor("Lovely and professional throughout.", 3), "Positive");
assert.equal(sentimentFor("I had a piercing done here.", 3), "Neutral");

// --- duplicate branch URLs ---------------------------------------------------
// Every Tish Lyon studio sits inside a John Lewis store, so it is easy to point
// several branches at one listing. That must fail loudly, not mislabel reviews.
assert.equal(duplicateUrl([["Liverpool", "https://maps.app.goo.gl/a"], ["Trafford", "https://maps.app.goo.gl/b"]]), null);
assert.equal(duplicateUrl([["Liverpool", "https://maps.app.goo.gl/a"], ["Trafford", "https://maps.app.goo.gl/a"]]), "https://maps.app.goo.gl/a");
assert.equal(duplicateUrl([["Liverpool", "https://maps.app.goo.gl/a"], ["Trafford", "https://Maps.App.Goo.gl/a/"]]), "https://Maps.App.Goo.gl/a/", "case and trailing slash must not hide a duplicate");

// --- apify mapping -----------------------------------------------------------
const mapped = mapItems("Liverpool", "https://maps.google.com/?cid=1", [
  { reviewId: "a1", name: "Ada Lovelace", text: "Spotless studio and the artist was lovely.", stars: 5, publishedAtDate: "2026-05-01T00:00:00Z", title: "Tish Lyon Liverpool", totalScore: 4.8, reviewsCount: 812 },
  { reviewId: "a2", name: "No Text", text: "   ", stars: 4, publishedAtDate: "2026-05-02T00:00:00Z" },
]);
assert.equal(mapped.reviews.length, 1, "empty review bodies are skipped");
assert.equal(mapped.reviews[0].studio, "Liverpool");
assert.equal(mapped.reviews[0].initials, "AL");
assert.equal(mapped.location.count, 812, "location count comes from reviewsCount, not the page size");
assert.equal(mapped.location.averageRating, 4.8);
assert.equal(mapped.location.tone, "blue");

// An actor version that renames the reviewer field must still map.
const renamed = mapItems("Trafford", "https://maps.google.com/?cid=2", [
  { reviewId: "b1", reviewerName: "Grace Hopper", text: "Booked again already.", stars: 5, publishedAtDate: "2026-05-03T00:00:00Z" },
]);
assert.equal(renamed.reviews[0].author, "Grace Hopper");
assert.equal(renamed.reviews[0].studio, "Trafford", "falls back to the configured branch when the actor omits a title");

// --- admin accounts ----------------------------------------------------------
// ADMIN_PASSWORD must be authoritative. Seeding alone would leave a compromised
// hash in place on a persistent volume after the env var was rotated.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-admin-"));
  process.env.DATA_DIR = dir;
  process.env.ADMIN_EMAILS = "hemant@wbj.team,admin@tishlyon.com";
  process.env.ADMIN_PASSWORD = "first-password";

  const { authenticate, ensureAdmin, listUsers, addUser } = await import("../src/lib/app-auth");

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

  JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8"));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("selfcheck OK");
