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
  // The owner's reply. Documented on the actor's page as these two names; both
  // arrive null when nobody has replied.
  responseFromOwnerText?: string;
  responseFromOwnerDate?: string;
};

export type ApifyResult = {
  reviews: StoredReview[];
  locations: StoredLocation[];
  errors: string[];
  /** Rows the actor returned, which is what Apify bills for. */
  fetched: number;
  /**
   * What Apify says the run actually cost, read back from the run object after
   * the fact. Absent when the lookup itself failed - an absent figure is
   * reported as unknown, never silently replaced with an estimate.
   */
  billedUsd?: number;
  /**
   * Rows Apify recorded for the run. This can exceed `fetched`: a run that
   * billed and then broke in transit returns no rows to us but was still
   * charged, which used to be recorded as zero spend.
   */
  billedItems?: number;
};

/**
 * Clock skew allowed when matching a run to the attempt that started it. Our
 * `Date.now()` and Apify's `startedAt` are different clocks, so the marker is
 * relaxed by this much before it is used as a lower bound.
 */
const clockSkewMs = () => (Number(process.env.APIFY_RUN_CLOCK_SKEW_SECONDS) || 60) * 1000;

/**
 * The real cost of the run this process just started.
 *
 * The sync endpoint gives the caller no run id: Apify documents only
 * `X-Apify-Pagination-Offset/Limit/Count/Total` on the response
 * (docs.apify.com/api/v2/act-run-sync-get-dataset-items-post, read 03 Sep 2026),
 * and warns "If the connection breaks, you will not receive any information
 * about the run and its status". So the run is looked up afterwards instead.
 *
 * ATTRIBUTION. The list is documented as sorted "by the `startedAt` field in
 * ascending order ... To sort the records in descending order, use `desc=1`"
 * (docs.apify.com/api/v2/act-runs-get), so `items[0]` under `desc` is the
 * newest-STARTED run of this actor - which is not necessarily ours. Anything
 * else on the same Apify account can run this actor: a second app instance, a
 * scheduled job, a click in the Apify console. `since` is captured before the
 * POST and is the marker: a run that started earlier than that cannot be ours.
 * If exactly one run started after the marker it is ours; if two or more did,
 * the attempt is *unattributed* and no cost figure is returned. Reporting
 * "unknown" is the correct answer there - charging the ledger for someone
 * else's run would be a fabricated measurement, which is worse than a gap.
 *
 * `billedItems` comes from the run's own dataset, not from the run object. The
 * abbreviated run in the list response carries no `stats` at all, and the full
 * run object's `stats` has no `itemCount` either (its fields are inputBodyLen,
 * mem*, cpu*, net*, durationMillis, runTimeSecs, metamorph, computeUnits) - so
 * the previous `run.stats.itemCount` read was always undefined, which silently
 * turned M6's "charge for what Apify processed" back into "charge zero" on every
 * billed-but-lost run. `itemCount` is a documented field of the dataset object
 * (docs.apify.com/api/v2/dataset-get), and `actRunId` there lets the attribution
 * be verified rather than assumed.
 *
 * Called after failures too, because that is exactly the case the ledger used to
 * miss. Never throws: cost reporting must not turn a good sync into a bad one.
 */
export async function lastRunUsage(token: string, since: number): Promise<{ billedUsd?: number; billedItems?: number; status?: string; unattributed?: string }> {
  const headers = { Authorization: `Bearer ${token}` };
  try {
    // limit=5, not 1: another run of the same actor starting after ours would be
    // items[0] and would hide ours entirely.
    const response = await fetch(`https://api.apify.com/v2/acts/${ACTOR}/runs?limit=5&desc=1`, { headers, cache: "no-store" });
    if (!response.ok) return { unattributed: `Apify returned ${response.status} for the run list.` };
    const body = await response.json() as {
      data?: { items?: Array<{ id?: string; startedAt?: string; status?: string; usageTotalUsd?: number; defaultDatasetId?: string }> };
    };
    const floor = since - clockSkewMs();
    const ours = (body?.data?.items || []).filter((run) => Number.isFinite(Date.parse(run.startedAt || "")) && Date.parse(run.startedAt!) >= floor);
    if (!ours.length) return { unattributed: "No run of this actor started after this attempt did, so Apify's cost for it could not be identified." };
    if (ours.length > 1) {
      return { unattributed: `${ours.length} runs of this actor started while this attempt was running, so its cost cannot be told apart from theirs. Not charging the ledger for a run that may not be ours.` };
    }
    const run = ours[0];
    const usage: { billedUsd?: number; billedItems?: number; status?: string } = {
      billedUsd: typeof run.usageTotalUsd === "number" ? run.usageTotalUsd : undefined,
      status: run.status,
    };

    if (!run.defaultDatasetId) return usage;
    // The dataset counters lag "up to 5 seconds" after a push, per the docs
    // above. Harmless here: this is read after the run has finished or timed
    // out, and an undercount by a few rows is not the failure M6 was about.
    const dataset = await fetch(`https://api.apify.com/v2/datasets/${run.defaultDatasetId}`, { headers, cache: "no-store" });
    if (!dataset.ok) return usage;
    const info = await dataset.json() as { data?: { itemCount?: number; actRunId?: string | null } };
    // actRunId is the dataset's own record of which run filled it, so this is a
    // check rather than an assumption.
    if (info.data?.actRunId && info.data.actRunId !== run.id) return usage;
    if (typeof info.data?.itemCount === "number") usage.billedItems = info.data.itemCount;
    return usage;
  } catch {
    return { unattributed: "Apify's run list could not be reached, so the cost of this attempt is unknown." };
  }
}

/**
 * Apify's documented run statuses are READY, RUNNING, SUCCEEDED, FAILED,
 * TIMING-OUT, TIMED-OUT, ABORTING and ABORTED. Only the finished ones carry a
 * final cost: a 408 arrives while the run is still being torn down, so its
 * `usageTotalUsd` can still grow after we read it. Say so rather than presenting
 * a partial figure as the total.
 */
const SETTLED = new Set(["SUCCEEDED", "FAILED", "TIMED-OUT", "ABORTED"]);

/** The cost sentence appended to a failed attempt's error message. */
function costDetail(usage: { billedUsd?: number; status?: string; unattributed?: string }) {
  if (usage.unattributed) return ` ${usage.unattributed}`;
  if (usage.billedUsd === undefined) return " Apify's cost for the attempt could not be read.";
  const partial = usage.status && !SETTLED.has(usage.status) ? ` so far - the run is still ${usage.status}, so the real figure may be higher` : "";
  return ` Apify billed $${usage.billedUsd} for the attempt${partial}.`;
}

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
      // Omitted rather than stored empty, so "no reply" and "replied with
      // nothing" cannot be confused downstream.
      ...(item.responseFromOwnerText?.trim()
        ? { replyText: item.responseFromOwnerText.trim(), replyDate: item.responseFromOwnerDate || "" }
        : {}),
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
 * Configured branches with no stored review yet - a studio added in Settings
 * that no sync has fetched. A routine sync only asks for reviews newer than the
 * last success, so without this a new studio's back catalogue is never pulled
 * (Leicester, 02 Oct 2026). Matched on the branch name AND on the Place ID that
 * every stored review carries in its Maps link (`query_place_id=`), so a review
 * filed under the listing's own title still counts for its branch.
 */
export function branchesWithoutReviews(branches: Array<[string, string]>, reviews: Array<{ studio: string; googleMapsUrl?: string }>): string[] {
  const studios = new Set(reviews.map((review) => review.studio.toLowerCase()));
  const urls = reviews.map((review) => review.googleMapsUrl || "");
  return branches
    .filter(([name, placeId]) => !studios.has(name.toLowerCase()) && !(placeId && urls.some((url) => url.includes(placeId))))
    .map(([name]) => name);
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
  /** Several branches by name; used for the first full pull of newly added studios. */
  onlyBranches?: string[];
} = {}): Promise<ApifyResult | null> {
  const token = process.env.APIFY_TOKEN;
  const all = branchPlaceIds();
  if (!token || !all.length) return null;

  const duplicate = duplicatePlaceId(all);
  if (duplicate) {
    return { reviews: [], locations: [], fetched: 0, errors: [`PLACE_IDS points more than one branch at ${duplicate}. Each branch needs its own place id.`] };
  }

  const wanted = options.onlyBranches?.length
    ? new Set(options.onlyBranches.map((name) => name.toLowerCase()))
    : options.onlyBranch ? new Set([options.onlyBranch.toLowerCase()]) : null;
  const branches = wanted ? all.filter(([branch]) => wanted.has(branch.toLowerCase())) : all;
  if (!branches.length) {
    return { reviews: [], locations: [], fetched: 0, errors: [`No branch named ${options.onlyBranches?.join(", ") || options.onlyBranch} in PLACE_IDS.`] };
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

  // The token used to travel in the query string, where every proxy and access
  // log on the path records it. Header instead.
  const timeout = Number(process.env.APIFY_RUN_TIMEOUT_SECONDS) || 300;
  const endpoint = `https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?timeout=${timeout}`;
  // Captured before the POST, so a run that started earlier than this cannot be
  // the one we are about to make. See lastRunUsage.
  const since = Date.now();
  let items: ApifyItem[];
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Apify ${response.status}: ${(await response.text()).slice(0, 200)}`);
    items = await response.json() as ApifyItem[];
    // A 200 carrying an error object instead of an array must not throw later in
    // mapItems - by then the run has been billed and the ledger not yet written.
    if (!Array.isArray(items)) throw new Error(`Apify returned a non-array body: ${JSON.stringify(items).slice(0, 200)}`);
  } catch (error) {
    // Every non-2xx lands here, which is what makes the documented timeout case
    // safe: "If the Actor run exceeds 300 seconds, the HTTP response will return
    // the 408 status code (Request Timeout)" is thrown by the !response.ok line
    // above, so a 408 and a broken connection take the identical path - look the
    // run up, charge the ledger for what Apify says it processed. The run may
    // well have been billed before either happened.
    const usage = await lastRunUsage(token, since);
    return {
      reviews: [],
      locations: [],
      fetched: 0,
      billedUsd: usage.billedUsd,
      billedItems: usage.billedItems,
      errors: [`${error instanceof Error ? error.message : "Apify run failed."}${costDetail(usage)}`],
    };
  }

  const usage = await lastRunUsage(token, since);
  // Not pushed into errors: an unmeasured cost is already reported as an
  // estimate rather than a measurement (monthCost.fullyMeasured), and errors on
  // this path change how the result is persisted.
  if (usage.unattributed) console.warn(`[apify] ${usage.unattributed}`);
  return { ...mapItems(branches, items), billedUsd: usage.billedUsd, billedItems: usage.billedItems };
}
