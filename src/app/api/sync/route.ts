import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { appUser } from "@/lib/app-auth";
import { encryptSession, googleSession, SESSION_COOKIE } from "@/lib/google-auth";
import { canReplace, mergeReviews, readWorkspace, writeWorkspace } from "@/lib/store";
import type { ReviewSource, StoredLocation, StoredReview } from "@/lib/store";
import { sentimentFor, topicsFor } from "@/lib/review-classify";
import { BUSINESS_NAME, branchName, formatDate, initialsFor, toneFor } from "@/lib/branches";
import { checkGate, estimatedCost, readLedger, recordRun, reviewsStartDate, writeLedger } from "@/lib/sync-budget";
import type { UsageLedger } from "@/lib/sync-budget";
import { fetchApifyReviews } from "@/lib/apify";
import { fetchPlacesReviews } from "@/lib/places";
import { demoData } from "@/lib/demo";

/** Guards the do/while below: a repeated nextPageToken would otherwise spin forever. */
const MAX_REVIEW_PAGES = 200;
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
 * Merges into stored data, refusing to let a weaker source overwrite a stronger
 * one. Returns the body and status rather than a response so a caller can attach
 * usage figures without re-parsing its own response.
 */
function persist(source: ReviewSource, reviews: StoredReview[], locations: StoredLocation[], errors: string[] = []) {
  const stored = readWorkspace();
  if (!canReplace(source, stored.source, stored.reviews.length)) {
    return {
      status: 409,
      body: { ...stored, skipped: `Kept existing ${stored.source} data - refusing to overwrite it with ${source}.` },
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
  writeWorkspace(payload);
  return { status: 200, body: payload };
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
    { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" },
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
  const cron = cronAuth(request);
  // Sync spends money and rewrites the shared dataset, so humans need the admin
  // role, not just a session. The cron secret stands in for an admin.
  if (cron !== "ok" && (await appUser())?.role !== "admin") {
    const error = cron === "unconfigured"
      ? "Scheduled sync is not configured: CRON_SECRET is unset on the server."
      : cron === "mismatch"
        ? "x-cron-secret does not match the server's CRON_SECRET."
        : "Admin access required.";
    return NextResponse.json({ error, cronAuth: cron }, { status: cron === "absent" ? 403 : 401 });
  }

  // ?full=1 backfills complete review history; the default keeps daily syncs cheap.
  // ?branch=Liverpool limits a backfill to one branch so a big pull stays inside
  // the platform request timeout. Backfill each branch in its own call.
  const params = new URL(request.url).searchParams;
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
  const gate = checkGate({ force: full || params.get("force") === "1" });
  if (!gate.allowed) {
    return NextResponse.json(
      { ...readWorkspace(), skipped: gate.reason, usage: usageSummary(gate.ledger) },
      { status: gate.status },
    );
  }

  // Refuse BEFORE spending: once Google is connected, business-profile outranks
  // apify and persist() would 409 the result - after Apify had already billed it.
  const stored = readWorkspace();
  if (!canReplace("apify", stored.source, stored.reviews.length)) {
    return NextResponse.json(
      { ...stored, skipped: `Kept existing ${stored.source} data - an apify sync cannot replace it. Reconnect Google to sync.`, usage: usageSummary(gate.ledger) },
      { status: 409 },
    );
  }

  // Reserve the attempt before the paid call. Written afterwards, a crash or a
  // concurrent run leaves lastRunAt stale, and the interval gate lets the next
  // tick spend again immediately.
  writeLedger({ ...gate.ledger, lastRunAt: new Date().toISOString() });

  const startDate = full ? null : reviewsStartDate(gate.ledger);
  const window = startDate ? `reviews since ${startDate}` : "full history";
  const apify = await fetchApifyReviews({
    startDate,
    maxReviews: full ? Number(process.env.APIFY_BACKFILL_MAX) || 5000 : undefined,
    onlyBranch: branch,
  });

  if (apify) {
    const before = readWorkspace();
    const known = new Set(before.source === "apify" ? before.reviews.map((review) => review.id) : []);
    const newReviews = apify.reviews.filter((review) => !known.has(review.id)).length;
    // Re-read the ledger: a run that raced this one has updated it since the
    // gate, and merging into the stale snapshot would under-count the spend.
    const ledger = recordRun(readLedger(), apify.fetched, newReviews);
    writeLedger(ledger);
    const usage = usageSummary(ledger);

    if (apify.errors.length && !apify.reviews.length) {
      return NextResponse.json({ error: apify.errors.join(" "), window, usage }, { status: 502 });
    }
    if (!apify.reviews.length) {
      // Nothing new in the window is the expected steady state, not a failure.
      return NextResponse.json({ ...before, window, fetched: 0, newReviews: 0, usage });
    }
    const { status, body } = persist("apify", apify.reviews, apify.locations, apify.errors);
    return NextResponse.json({ ...body, window, fetched: apify.fetched, newReviews, usage }, { status });
  }

  const places = await fetchPlacesReviews();
  if (places?.reviews.length) {
    const { status, body } = persist("places", places.reviews, places.locations);
    return NextResponse.json(body, { status });
  }

  const demo = demoData();
  const { status, body } = persist("demo", demo.reviews, demo.locations);
  return NextResponse.json(body, { status });
}
