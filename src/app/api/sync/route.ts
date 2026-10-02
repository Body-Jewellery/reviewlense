import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { appUser, sessionCookieOptions } from "@/lib/app-auth";
import { encryptSession, googleSession, SESSION_COOKIE } from "@/lib/google-auth";
import { canReplace, mergeReviews, readWorkspace, writeWorkspace } from "@/lib/store";
import type { ReviewSource, StoredLocation, StoredReview } from "@/lib/store";
import { sentimentFor, topicsFor } from "@/lib/review-classify";
import { deriveReviews } from "@/lib/derive";
import { BUSINESS_NAME, branchName, formatDate, initialsFor, toneFor } from "@/lib/branches";
import { backfillMaxReviews, checkGate, estimatedCost, isDeployed, readLedger, recordRun, reviewsStartDate, writeLedger } from "@/lib/sync-budget";
import { branchPlaceIds } from "@/lib/branches";
import type { UsageLedger } from "@/lib/sync-budget";
import { branchesWithoutReviews, fetchApifyReviews } from "@/lib/apify";
import { fetchPlacesReviews } from "@/lib/places";
import { demoData } from "@/lib/demo";

/**
 * Never cached. This reads JSON files on the mounted volume that the owner can
 * change at any moment - the roster, the topic rules, the spend ledger - so a
 * cached GET response would show them a stale dashboard after their own edit.
 *
 * Stated precisely, because a stale response during the audit was first blamed
 * on this: the actual cause was the readers handing out their module-level
 * default for mutation (see the clone() note in settings.ts). This marker is
 * correct on its own merits - a response derived from mutable files must not be
 * cached - but it was not what fixed that bug.
 */
export const dynamic = "force-dynamic";

/** Guards the do/while below: a repeated nextPageToken would otherwise spin forever. */
const MAX_REVIEW_PAGES = Number(process.env.MAX_REVIEW_PAGES) || 200;

/**
 * One paid run at a time.
 *
 * Two requests could both clear the gate before either wrote to the ledger, and
 * both would then start a billed run - the CI workflow's concurrency group only
 * covers the workflow, not a dashboard click landing on the same tick.
 *
 * ponytail: in-process only, which is enough for a single Railway instance and
 * wrong the moment there are two. A lock file on the shared volume is the
 * upgrade if the service is ever scaled out.
 */
let paidRunInFlight: number | null = null;
const IN_FLIGHT_TIMEOUT_MS = 10 * 60 * 1000;
const STAR_RATINGS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

/**
 * Distinguishes the three cron failure modes. A bare 401 cannot tell an unset
 * server-side secret from a mismatched one, which makes a scheduled job that
 * silently never runs very hard to diagnose. Reveals nothing about the value.
 */
function cronAuth(request: Request): "ok" | "absent" | "unconfigured" | "mismatch" {
  const provided = request.headers.get("x-cron-secret");
  if (!provided) return "absent";
  const secret = process.env.CRON_SECRET;
  if (!secret) return "unconfigured";
  if (secret.length !== provided.length) return "mismatch";
  return crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(provided)) ? "ok" : "mismatch";
}

function mergeLocations(existing: StoredLocation[], incoming: StoredLocation[]) {
  const byName = new Map(existing.map((location) => [location.name, location]));
  for (const location of incoming) byName.set(location.name, location);
  return [...byName.values()];
}

/**
 * The one way this route is allowed to put a workspace in a response.
 *
 * `artists` is derived on read and never stored, so a body built by spreading
 * the stored workspace carries reviews without it - and the dashboard replaces
 * its entire review list with whatever this route returns. Priority is
 * `rating === 5 && an artist named`, so every such response silently zeroed
 * Priority and every artist panel until the next page load.
 *
 * The first fix only covered persist(), which runs when a sync brings something
 * back. It missed the steady state - "nothing new in the window" - which is the
 * most common sync of all and returned the raw workspace at status 200. Hence a
 * helper rather than a fix per exit: the exits kept outnumbering the fixes.
 *
 * `reviews` is assigned after both spreads so it cannot be overwritten by
 * either one.
 */
function syncBody<W extends { reviews: StoredReview[] }, T extends object>(workspace: W, extra?: T) {
  return { ...workspace, ...extra, reviews: deriveReviews(workspace.reviews) };
}

/**
 * Merges into stored data, refusing to let a weaker source overwrite a stronger
 * one. Returns the body and status rather than a response so a caller can attach
 * usage figures without re-parsing its own response.
 */
function persist(source: ReviewSource, reviews: StoredReview[], locations: StoredLocation[], errors: string[] = []) {
  const stored = readWorkspace();
  if (!canReplace(source, stored.source, stored.reviews.length)) {
    return {
      status: 409,
      body: syncBody(stored, {
        skipped: `Kept existing ${stored.source} data - refusing to overwrite it with ${source}.`,
      }),
    };
  }
  // A partial pull (some locations errored) merges instead of replacing, so a
  // 1-of-5 success cannot delete the other four branches' stored reviews.
  const sameSource = stored.source === source || errors.length > 0;
  const payload = {
    reviews: mergeReviews(sameSource ? stored.reviews : [], reviews),
    locations: mergeLocations(sameSource ? stored.locations : [], locations),
    syncedAt: new Date().toISOString(),
    source,
    errors,
  };
  // The volume keeps the raw reviews - `artists` is derived on read, never
  // stored - but the response has to carry the derived fields, because the
  // dashboard swaps its whole review list for whatever this returns.
  writeWorkspace(payload);
  return { status: 200, body: syncBody(payload) };
}

/** Ledger figures worth returning to a caller: what this month has cost so far. */
function usageSummary(ledger: UsageLedger) {
  const budget = Number(process.env.APIFY_MONTHLY_REVIEW_BUDGET) || 20000;
  return {
    month: ledger.month,
    reviewsFetched: ledger.reviewsFetched,
    budget,
    estimatedCostUsd: estimatedCost(ledger.reviewsFetched),
    runs: ledger.runs,
    lastSuccessAt: ledger.lastSuccessAt,
  };
}

async function accessTokenFor(session: { accessToken: string; refreshToken?: string; expiresAt: number }) {
  if (session.expiresAt >= Date.now() + 60_000 || !session.refreshToken) return session.accessToken;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
      refresh_token: session.refreshToken,
      grant_type: "refresh_token",
    }),
    cache: "no-store",
  });
  if (!response.ok) return session.accessToken;
  const refreshed = await response.json() as { access_token?: string; expires_in?: number };
  if (!refreshed.access_token) return session.accessToken;
  (await cookies()).set(
    SESSION_COOKIE,
    encryptSession({ accessToken: refreshed.access_token, refreshToken: session.refreshToken, expiresAt: Date.now() + (refreshed.expires_in || 3600) * 1000 }),
    sessionCookieOptions(),
  );
  return refreshed.access_token;
}

async function fetchBusinessProfile(accessToken: string) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const accountsResponse = await fetch("https://mybusinessaccountmanagement.googleapis.com/v1/accounts", { headers, cache: "no-store" });
  if (!accountsResponse.ok) throw new Error("Google could not return your Business Profile accounts. Check that Business Profile API access is enabled.");
  const accounts = await accountsResponse.json() as { accounts?: Array<{ name?: string }> };

  const reviews: StoredReview[] = [];
  const locations: StoredLocation[] = [];
  const errors: string[] = [];

  for (const account of accounts.accounts || []) {
    if (!account.name) continue;
    const locationsResponse = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?pageSize=100&readMask=name,title,metadata,storeCode`, { headers, cache: "no-store" });
    if (!locationsResponse.ok) {
      errors.push(`${account.name}: could not list locations (${locationsResponse.status}).`);
      continue;
    }
    const locationData = await locationsResponse.json() as { locations?: Array<{ name?: string; title?: string; metadata?: { mapsUri?: string } }> };

    for (const location of locationData.locations || []) {
      if (!location.name) continue;
      const studio = branchName(location.title || "Google Business Profile location");
      const mapsUrl = location.metadata?.mapsUri || "";
      let pageToken = "";
      let pages = 0;
      let totalReviewCount = 0;
      let averageRating = 0;
      // One failing location must not discard every other location that succeeded.
      try {
        do {
          const query = new URLSearchParams({ pageSize: "50", orderBy: "updateTime desc" });
          if (pageToken) query.set("pageToken", pageToken);
          const reviewsResponse = await fetch(`https://mybusiness.googleapis.com/v4/${location.name}/reviews?${query}`, { headers, cache: "no-store" });
          if (!reviewsResponse.ok) throw new Error(`reviews request failed (${reviewsResponse.status})`);
          const reviewData = await reviewsResponse.json() as {
            reviews?: Array<{ name?: string; starRating?: string; comment?: string; updateTime?: string; reviewer?: { displayName?: string } }>;
            averageRating?: number;
            totalReviewCount?: number;
            nextPageToken?: string;
          };
          totalReviewCount = reviewData.totalReviewCount || totalReviewCount;
          averageRating = reviewData.averageRating || averageRating;
          const nextToken = reviewData.nextPageToken || "";
          pageToken = nextToken === pageToken ? "" : nextToken;

          for (const review of reviewData.reviews || []) {
            const text = review.comment || "";
            const rating = STAR_RATINGS[review.starRating || ""] || 0;
            const author = review.reviewer?.displayName || "Google reviewer";
            reviews.push({
              id: review.name || `${location.name}-${review.updateTime}`,
              studio,
              initials: initialsFor(author),
              author,
              date: formatDate(review.updateTime),
              dateISO: review.updateTime,
              rating,
              text,
              sentiment: sentimentFor(text, rating),
              topics: topicsFor(text),
              googleMapsUrl: mapsUrl,
            });
          }
        } while (pageToken && ++pages < MAX_REVIEW_PAGES);
        if (pages >= MAX_REVIEW_PAGES) errors.push(`${studio}: stopped at ${MAX_REVIEW_PAGES} pages.`);
      } catch (error) {
        errors.push(`${studio}: ${error instanceof Error ? error.message : "review fetch failed"}`);
      }

      locations.push({ name: studio, count: totalReviewCount, averageRating, tone: toneFor(studio), business: BUSINESS_NAME, url: mapsUrl });
    }
  }

  return { reviews, locations, errors };
}

export async function POST(request: Request) {
  const params = new URL(request.url).searchParams;
  const cron = cronAuth(request);
  // Any signed-in member may sync - the owner's decision, 09 Sep 2026: "I want
  // all the users to be able to sync reviews, not just the admin". Until then
  // humans needed the admin role and a member could only issue the single-branch
  // "Refresh replies" request. Sync still spends money, so the guards that
  // matter are unchanged and server side: SYNC_PAUSED, the monthly review
  // budget, the projected-size gate, and one paid run at a time. The cron
  // secret stands in for a session on the scheduled job.
  const user = await appUser();
  if (cron !== "ok" && !user) {
    const error = cron === "unconfigured"
      ? "Scheduled sync is not configured: CRON_SECRET is unset on the server."
      : cron === "mismatch"
        ? "x-cron-secret does not match the server's CRON_SECRET."
        : "Sign in required.";
    return NextResponse.json({ error, cronAuth: cron }, { status: 401 });
  }

  // ?full=1 backfills complete review history; the default keeps daily syncs cheap.
  // ?branch=Liverpool limits a backfill to one branch so a big pull stays inside
  // the platform request timeout. Backfill each branch in its own call.
  const full = params.get("full") === "1";
  const branch = params.get("branch") || undefined;

  const session = await googleSession();
  if (session) {
    try {
      const result = await fetchBusinessProfile(await accessTokenFor(session));
      if (result.reviews.length) {
        const { status, body } = persist("business-profile", result.reviews, result.locations, result.errors);
        return NextResponse.json(body, { status });
      }
      return NextResponse.json({ error: result.errors.join(" ") || "Business Profile returned no reviews." }, { status: 502 });
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Business Profile sync failed." }, { status: 502 });
    }
  }

  // Apify bills per returned review, so every paid run passes the gate first:
  // paused, monthly budget, then minimum interval. force covers a backfill or a
  // deliberate "sync now" and still respects paused and budget.
  // Ceiling this run could return, so the budget gate can refuse before the
  // spend rather than after. maxReviews is per place, so it multiplies.
  const branchCount = (branch ? branchPlaceIds().filter(([name]) => name.toLowerCase() === branch.toLowerCase()) : branchPlaceIds()).length;
  const perPlace = full ? Number(process.env.APIFY_BACKFILL_MAX) || 5000 : Number(process.env.APIFY_MAX_REVIEWS) || 50;
  // A routine run also pulls the full history of any studio no sync has fetched
  // yet (added in Settings since the last run). Only when the window is
  // incremental: with no lastSuccessAt the main run is already full history.
  const held = readWorkspace();
  const newBranches = !full && !branch && held.source === "apify" && held.reviews.length && readLedger().lastSuccessAt
    ? branchesWithoutReviews(branchPlaceIds(), held.reviews)
    : [];
  // Charged up front like the main run, so the budget gate sees the whole spend.
  const projectedReviews = branchCount * perPlace + newBranches.length * backfillMaxReviews();

  const gate = checkGate({ force: full || params.get("force") === "1", projectedReviews });
  if (!gate.allowed) {
    return NextResponse.json(
      syncBody(readWorkspace(), { skipped: gate.reason, usage: usageSummary(gate.ledger) }),
      { status: gate.status },
    );
  }

  // Refuse BEFORE spending: once Google is connected, business-profile outranks
  // apify and persist() would 409 the result - after Apify had already billed it.
  const stored = readWorkspace();
  if (!canReplace("apify", stored.source, stored.reviews.length)) {
    return NextResponse.json(
      syncBody(stored, { skipped: `Kept existing ${stored.source} data - an apify sync cannot replace it. Reconnect Google to sync.`, usage: usageSummary(gate.ledger) }),
      { status: 409 },
    );
  }

  if (paidRunInFlight && Date.now() - paidRunInFlight < IN_FLIGHT_TIMEOUT_MS) {
    return NextResponse.json(
      syncBody(stored, { skipped: "A sync is already running. Wait for it to finish rather than starting a second billed run.", usage: usageSummary(gate.ledger) }),
      { status: 409 },
    );
  }
  paidRunInFlight = Date.now();

  // Reserve the attempt before the paid call. Written afterwards, a crash or a
  // concurrent run leaves lastRunAt stale, and the interval gate lets the next
  // tick spend again immediately.
  writeLedger({ ...gate.ledger, lastRunAt: new Date().toISOString() });

  const startDate = full ? null : reviewsStartDate(gate.ledger);
  const window = startDate
    ? `reviews since ${startDate}${newBranches.length ? `; full history for ${newBranches.join(", ")}` : ""}`
    : "full history";
  const runs: NonNullable<Awaited<ReturnType<typeof fetchApifyReviews>>>[] = [];
  try {
    const main = await fetchApifyReviews({
      startDate,
      maxReviews: full ? perPlace : undefined,
      onlyBranch: branch,
    });
    if (main) runs.push(main);
    // Second paid run, same lock: the new studios' whole history, one actor run for all of them.
    if (main && newBranches.length) {
      const backfill = await fetchApifyReviews({ startDate: null, maxReviews: backfillMaxReviews(), onlyBranches: newBranches });
      if (backfill) runs.push(backfill);
    }
  } finally {
    paidRunInFlight = null;
  }

  if (runs.length) {
    const before = readWorkspace();
    const known = new Set(before.source === "apify" ? before.reviews.map((review) => review.id) : []);
    // Re-read the ledger: a run that raced this one has updated it since the
    // gate, and merging into the stale snapshot would under-count the spend.
    // Pass Apify's own figures: charge the budget for what it processed, and
    // keep the real dollar cost rather than re-deriving it from a static rate.
    // One ledger entry per actor run, so each carries its own billed figure.
    let ledger = readLedger();
    for (const run of runs) {
      const fresh = run.reviews.filter((review) => !known.has(review.id)).length;
      ledger = recordRun(ledger, run.fetched, fresh, new Date(), { billedUsd: run.billedUsd, billedItems: run.billedItems });
      for (const review of run.reviews) known.add(review.id);
    }
    writeLedger(ledger);
    const usage = usageSummary(ledger);
    const apify = {
      reviews: runs.flatMap((run) => run.reviews),
      locations: mergeLocations(runs[0].locations, runs.slice(1).flatMap((run) => run.locations)),
      errors: runs.flatMap((run) => run.errors),
      fetched: runs.reduce((sum, run) => sum + run.fetched, 0),
    };
    // Distinct ids: a recent review at a new studio can come back in both runs.
    const storedIds = new Set(before.source === "apify" ? before.reviews.map((review) => review.id) : []);
    const newReviews = new Set(apify.reviews.map((review) => review.id).filter((id) => !storedIds.has(id))).size;

    if (apify.errors.length && !apify.reviews.length) {
      return NextResponse.json({ error: apify.errors.join(" "), window, usage }, { status: 502 });
    }
    if (!apify.reviews.length) {
      // Nothing new in the window is the expected steady state, not a failure.
      return NextResponse.json(syncBody(before, { window, fetched: 0, newReviews: 0, usage }));
    }
    const { status, body } = persist("apify", apify.reviews, apify.locations, apify.errors);
    return NextResponse.json({ ...body, window, fetched: apify.fetched, newReviews, usage }, { status });
  }

  const places = await fetchPlacesReviews();
  if (places?.reviews.length) {
    const { status, body } = persist("places", places.reviews, places.locations);
    return NextResponse.json(body, { status });
  }

  // Demo data is a local development fixture and must never be written to a
  // deployed store. It invents five members of staff (Maya, Sophie, Jess, Ava)
  // who then appear as roster suggestions with current-looking dates, and it
  // invents per-branch review counts and averages that render identically to
  // Google's own figures. canReplace lets it through whenever the store is
  // empty - which is exactly the lost-volume case, the one time it would be
  // mistaken for real data.
  if (isDeployed()) {
    return NextResponse.json(
      syncBody(readWorkspace(), {
        error: "No review source returned anything. Check APIFY_TOKEN and PLACE_IDS - refusing to fill the dashboard with demo data.",
      }),
      { status: 502 },
    );
  }

  const demo = demoData();
  const { status, body } = persist("demo", demo.reviews, demo.locations);
  return NextResponse.json(body, { status });
}
