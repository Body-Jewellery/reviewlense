import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { COST_PER_1K, estimatedCost, monthCost, monthlyBudget, readLedger } from "@/lib/sync-budget";
import { branchPlaceIds } from "@/lib/branches";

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

/**
 * What a sync is likely to cost and how much of the Apify spend cap is left.
 * Admin-only: it exposes spend and touches the Apify account.
 */
export async function GET() {
  if ((await appUser())?.role !== "admin") {
    return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  }
  const ledger = readLedger();

  // Median of recent routine runs, not the mean: one full backfill of several
  // hundred reviews would otherwise dominate the estimate for every sync.
  //
  // "Routine" used to be hardcoded as fewer than 200 reviews, which was an
  // invented number - and a broken one, because the routine ceiling is five
  // branches times APIFY_MAX_REVIEWS, i.e. 250 by default. A run of 200-250 was
  // excluded, so if every recent run was that size the estimate collapsed to
  // zero and the price vanished from the footer exactly when syncs got big.
  // Derived from the real ceiling now, with room for the overlap window.
  const routineCeiling = Number(process.env.SYNC_ROUTINE_CEILING) || (Number(process.env.APIFY_MAX_REVIEWS) || 50) * Math.max(1, branchPlaceIds().length) * 2;
  const incremental = ledger.history
    .filter((run) => run.reviews > 0 && run.reviews <= routineCeiling)
    .map((run) => run.reviews)
    .sort((a, b) => a - b);
  const typicalReviews = incremental.length ? incremental[Math.floor(incremental.length / 2)] : 0;

  // Apify's own figure for a run of that size where we have one, rather than a
  // rate multiplied by a row count.
  const measuredRuns = ledger.history.filter((run) => typeof run.costUsd === "number" && run.reviews > 0);
  const perReview = measuredRuns.length
    ? measuredRuns.reduce((sum, run) => sum + (run.costUsd || 0), 0) / measuredRuns.reduce((sum, run) => sum + run.reviews, 0)
    : null;

  const spend = monthCost(ledger);
  const payload: Record<string, unknown> = {
    costPer1k: perReview !== null ? Math.round(perReview * 1000 * 10000) / 10000 : COST_PER_1K,
    /** True when the rate above came from Apify rather than from the fallback. */
    costPer1kMeasured: perReview !== null,
    typicalReviews,
    estimatedSyncCostUsd: perReview !== null ? Math.round(typicalReviews * perReview * 10000) / 10000 : estimatedCost(typicalReviews),
    monthReviews: ledger.reviewsFetched,
    monthCostUsd: spend.totalUsd,
    monthCostMeasured: spend.fullyMeasured,
    monthBudget: monthlyBudget(),
    lastSuccessAt: ledger.lastSuccessAt,
    // What a full resync could return, so the confirmation dialog can quote a
    // real ceiling instead of a frozen figure. Per place, times the branches.
    backfillCeiling: (Number(process.env.APIFY_BACKFILL_MAX) || 5000) * Math.max(1, branchPlaceIds().length),
  };

  const token = process.env.APIFY_TOKEN;
  if (token) {
    try {
      const response = await fetch("https://api.apify.com/v2/users/me/limits", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (response.ok) {
        const body = await response.json() as { data?: { current?: Record<string, number>; limits?: Record<string, number> } };
        const used = body.data?.current?.monthlyUsageUsd;
        const limit = body.data?.limits?.maxMonthlyUsageUsd;
        if (typeof used === "number") payload.apifyMonthlyUsageUsd = used;
        if (typeof limit === "number") payload.apifyMonthlyLimitUsd = limit;
        // This is headroom under the spend cap the account owner set - NOT a
        // credit balance. Apify's own docs for this endpoint say it "does not
        // report prepaid credit balance", and the footer used to label it
        // "Apify credit left", which is a different and larger claim.
        if (typeof used === "number" && typeof limit === "number") payload.apifyCapHeadroomUsd = Math.max(0, limit - used);
        else if (typeof used === "number") payload.apifyNoCapSet = true;
      } else {
        payload.apifyError = `Apify returned ${response.status}`;
      }
    } catch {
      payload.apifyError = "Could not reach Apify.";
    }
  }

  return NextResponse.json(payload);
}
