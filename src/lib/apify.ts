import { sentimentFor, topicsFor } from "./review-classify";
import { BUSINESS_NAME, branchMapsUrls, branchName, formatDate, initialsFor, toneFor } from "./branches";
import type { StoredLocation, StoredReview } from "./store";

const ACTOR = process.env.APIFY_ACTOR || "compass~google-maps-reviews-scraper";

/** Apify actor output. Field names drift between actor versions, so read defensively. */
type ApifyItem = {
  reviewId?: string;
  reviewUrl?: string;
  name?: string;
  reviewerName?: string;
  text?: string;
  stars?: number;
  publishedAtDate?: string;
  title?: string;
  placeId?: string;
  url?: string;
  totalScore?: number;
  reviewsCount?: number;
};

/** Returns the first Maps URL claimed by more than one branch, or null. */
export function duplicateUrl(branches: Array<[string, string]>) {
  const seen = new Set<string>();
  for (const [, url] of branches) {
    const normalized = url.trim().replace(/\/+$/, "").toLowerCase();
    if (seen.has(normalized)) return url;
    seen.add(normalized);
  }
  return null;
}

export function mapItems(branch: string, mapsUrl: string, items: ApifyItem[]) {
  const reviews: StoredReview[] = [];
  let count = 0;
  let averageRating = 0;
  let title = branch;

  for (const item of items) {
    if (item.title) title = item.title;
    if (item.reviewsCount) count = item.reviewsCount;
    if (item.totalScore) averageRating = item.totalScore;

    const text = (item.text || "").trim();
    if (!text) continue;
    const author = item.reviewerName || item.name || "Google reviewer";
    const rating = item.stars || 0;
    reviews.push({
      id: item.reviewId || item.reviewUrl || `${item.placeId || branch}-${item.publishedAtDate}-${author}`,
      studio: branchName(title) === title ? branch : branchName(title),
      initials: initialsFor(author),
      author,
      date: formatDate(item.publishedAtDate),
      dateISO: item.publishedAtDate,
      rating,
      text,
      sentiment: sentimentFor(text, rating),
      topics: topicsFor(text),
      googleMapsUrl: item.url || mapsUrl,
    });
  }

  const studio = reviews[0]?.studio || branch;
  const location: StoredLocation = {
    name: studio,
    count: count || reviews.length,
    tone: toneFor(studio),
    business: BUSINESS_NAME,
    url: mapsUrl,
    averageRating,
  };
  return { reviews, location };
}

async function runActor(token: string, mapsUrl: string, maxReviews: number) {
  const endpoint = `https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}&timeout=300`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      startUrls: [{ url: mapsUrl }],
      maxReviews,
      reviewsSort: "newest",
      language: "en",
      personalData: true,
    }),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Apify ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return await response.json() as ApifyItem[];
}

/**
 * Pull reviews for every branch in BRANCH_MAPS_URLS. Returns null when unconfigured
 * so the caller can fall through to the next source.
 *
 * ponytail: one synchronous actor run per branch, capped at Apify's 300s sync limit.
 * A branch with more than ~2k reviews will time out on first backfill; switch to
 * POST /v2/acts/{id}/runs plus status polling if that happens.
 */
export async function fetchApifyReviews(maxReviews = Number(process.env.APIFY_MAX_REVIEWS) || 50, onlyBranch?: string) {
  const token = process.env.APIFY_TOKEN;
  const all = branchMapsUrls();
  const branches = onlyBranch ? all.filter(([branch]) => branch.toLowerCase() === onlyBranch.toLowerCase()) : all;
  if (!token || !branches.length) return null;

  // Two branches sharing a Maps URL means one listing scraped twice: dedupe by
  // review id would collapse them and attribute every review to whichever branch
  // ran last. Refuse rather than store confident nonsense.
  const duplicate = duplicateUrl(all);
  if (duplicate) {
    return { reviews: [], locations: [], errors: [`BRANCH_MAPS_URLS points more than one branch at ${duplicate}. Each branch needs its own Google listing URL.`] };
  }

  const reviews: StoredReview[] = [];
  const locations: StoredLocation[] = [];
  const errors: string[] = [];

  for (const [branch, mapsUrl] of branches) {
    try {
      const mapped = mapItems(branch, mapsUrl, await runActor(token, mapsUrl, maxReviews));
      reviews.push(...mapped.reviews);
      locations.push(mapped.location);
    } catch (error) {
      errors.push(`${branch}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  if (!reviews.length) return { reviews, locations, errors: errors.length ? errors : ["Apify returned no reviews."] };
  return { reviews, locations, errors };
}
