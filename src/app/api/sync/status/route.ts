import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { COST_PER_1K, estimatedCost, readLedger } from "@/lib/sync-budget";

/**
 * What a sync is likely to cost and how much Apify credit is left. Admin-only:
 * it exposes spend and touches the Apify account.
 */
export async function GET() {
  if ((await appUser())?.role !== "admin") {
    return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  }
  const ledger = readLedger();

  // Median of recent runs, not the mean: one full backfill of several hundred
  // reviews would otherwise dominate the estimate for every routine sync.
  const incremental = ledger.history.filter((run) => run.reviews > 0 && run.reviews < 200).map((run) => run.reviews).sort((a, b) => a - b);
  const typicalReviews = incremental.length ? incremental[Math.floor(incremental.length / 2)] : 0;

  const budget = Number(process.env.APIFY_MONTHLY_REVIEW_BUDGET) || 20000;
  const payload: Record<string, unknown> = {
    costPer1k: COST_PER_1K,
    typicalReviews,
    estimatedSyncCostUsd: estimatedCost(typicalReviews),
    monthReviews: ledger.reviewsFetched,
    monthCostUsd: estimatedCost(ledger.reviewsFetched),
    monthBudget: budget,
    lastSuccessAt: ledger.lastSuccessAt,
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
        if (typeof used === "number" && typeof limit === "number") payload.apifyRemainingUsd = Math.max(0, limit - used);
      } else {
        payload.apifyError = `Apify returned ${response.status}`;
      }
    } catch {
      payload.apifyError = "Could not reach Apify.";
    }
  }

  return NextResponse.json(payload);
}
