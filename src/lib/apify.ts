import { sentimentFor, topicsFor } from "./review-classify";
import { BUSINESS_NAME, branchName, branchPlaceIds, duplicatePlaceId, formatDate, initialsFor, toneFor } from "./branches";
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
  rating?: number;
  publishedAtDate?: string;
  title?: string;
  placeId?: string;
  url?: string;
  totalScore?: number;
  reviewsCount?: number;
};

export type ApifyResult = {
  reviews: StoredReview[];
  locations: StoredLocation[];
  errors: string[];
  /** Rows the actor returned, which is what Apify bills for. */
  fetched: number;
};

/**
 * Groups actor output by place id and maps it onto stored review shape.
 * Exported for the self-check, which is where the field-name tolerance is pinned.
 */
export function mapItems(branches: Array<[string, string]>, items: ApifyItem[]): ApifyResult {
  const branchByPlaceId = new Map(branches.map(([branch, placeId]) => [placeId, branch]));
  const reviews: StoredReview[] = [];
  const stats = new Map<string, { title: string; count: number; averageRating: number; url: string }>();
  const errors: string[] = [];
  const unknown = new Set<string>();

  for (const item of items) {
    const placeId = item.placeId || "";
    const branch = branchByPlaceId.get(placeId);
    if (!branch) {
      // Attributing a review to the wrong studio is worse than dropping it.
      if (placeId) unknown.add(placeId);
      continue;
    }

    const resolved = branchName(item.title || branch);
    const studio = resolved === (item.title || branch) ? branch : resolved;

    const entry = stats.get(branch) || { title: item.title || branch, count: 0, averageRating: 0, url: item.url || "" };
    if (item.reviewsCount) entry.count = item.reviewsCount;
    if (item.totalScore) entry.averageRating = item.totalScore;
    if (item.url) entry.url = item.url;
    stats.set(branch, entry);

    const text = (item.text || "").trim();
    const author = item.reviewerName || item.name || "Google reviewer";
    // Actor versions have shipped the star value under either field.
    const rating = item.stars || item.rating || 0;
    // Rating-only reviews (stars, no words) are the majority on Google. They were
    // previously discarded here, which made every dashboard count disagree with
    // the listing totals - and they had already been paid for.
    if (!text && !rating) continue;
    reviews.push({
      id: item.reviewId || item.reviewUrl || `${placeId}-${item.publishedAtDate}-${author}`,
      studio,
      initials: initialsFor(author),
      author,
      date: formatDate(item.publishedAtDate),
      dateISO: item.publishedAtDate,
      rating,
      text,
      sentiment: sentimentFor(text, rating),
      topics: topicsFor(text),
      googleMapsUrl: item.url || "",
      reviewUrl: item.reviewUrl || "",
    });
  }

  if (unknown.size) errors.push(`Ignored reviews for unconfigured place ids: ${[...unknown].join(", ")}`);

  const locations: StoredLocation[] = [...stats.entries()].map(([branch, entry]) => ({
    name: branch,
    count: entry.count,
    tone: toneFor(branch),
    business: BUSINESS_NAME,
    url: entry.url,
    averageRating: entry.averageRating,
  }));

  return { reviews, locations, errors, fetched: items.length };
}

/**
 * One actor run covering every branch.
 *
 * `startDate` is the cost lever. Apify bills per returned review, so a routine
 * sync asks only for reviews newer than the last successful run instead of a
 * fixed newest-N page that is almost entirely rows already stored. maxReviews
 * stays as a ceiling against a bad date window, not as the primary limit.
 */
export async function fetchApifyReviews(options: {
  startDate?: string | null;
  maxReviews?: number;
  onlyBranch?: string;
} = {}): Promise<ApifyResult | null> {
  const token = process.env.APIFY_TOKEN;
  const all = branchPlaceIds();
  if (!token || !all.length) return null;

  const duplicate = duplicatePlaceId(all);
  if (duplicate) {
    return { reviews: [], locations: [], fetched: 0, errors: [`PLACE_IDS points more than one branch at ${duplicate}. Each branch needs its own place id.`] };
  }

  const branches = options.onlyBranch
    ? all.filter(([branch]) => branch.toLowerCase() === options.onlyBranch!.toLowerCase())
    : all;
  if (!branches.length) {
    return { reviews: [], locations: [], fetched: 0, errors: [`No branch named ${options.onlyBranch} in PLACE_IDS.`] };
  }

  const input: Record<string, unknown> = {
    placeIds: branches.map(([, placeId]) => placeId),
    // reviewsStartDate is only honoured alongside the newest sort order.
    reviewsSort: "newest",
    reviewsOrigin: "google",
    language: "en",
    personalData: true,
    // || not ??: Number(undefined) is NaN, which ?? passes through and JSON
    // serialises as null - i.e. no ceiling at all, on every routine sync.
    maxReviews: options.maxReviews || Number(process.env.APIFY_MAX_REVIEWS) || 50,
  };
  if (options.startDate) input.reviewsStartDate = options.startDate;

  const endpoint = `https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}&timeout=300`;
  let items: ApifyItem[];
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Apify ${response.status}: ${(await response.text()).slice(0, 200)}`);
    items = await response.json() as ApifyItem[];
    // A 200 carrying an error object instead of an array must not throw later in
    // mapItems - by then the run has been billed and the ledger not yet written.
    if (!Array.isArray(items)) throw new Error(`Apify returned a non-array body: ${JSON.stringify(items).slice(0, 200)}`);
  } catch (error) {
    return { reviews: [], locations: [], fetched: 0, errors: [error instanceof Error ? error.message : "Apify run failed."] };
  }

  return mapItems(branches, items);
}
