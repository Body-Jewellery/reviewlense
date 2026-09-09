import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { readRoster } from "@/lib/artists";
import { readSettings } from "@/lib/settings";
import { deriveReviews } from "@/lib/derive";
import { dayRange, rankArtists, starsAt } from "@/lib/mentions";
import { daySpan, isDay } from "@/lib/day";
import { influencerDiscountsQuery, posNetSalesQuery, shopifyConfigured, shopifyql, staffAmounts } from "@/lib/shopify";
import { computeBonuses, mappingFromRoster } from "@/lib/bonus";

/**
 * One payroll calculation for an inclusive London date range: the two Shopify
 * reports plus this workspace's own five-star artist mentions, combined by
 * computeBonuses. Nothing is stored - the payroll CSV the browser builds
 * afterwards is the record.
 *
 * Mentions are counted in-process by the same rankArtists() the "Most mentioned
 * artists" panel uses, over the same derived reviews (roster, blocked terms,
 * capital guard, studio scopes all applied), so the pay figure and the panel
 * cannot disagree.
 *
 * Admin only: this is pay. Never cached: it reads the volume.
 */
export const dynamic = "force-dynamic";

/** A year is the longest range that still means anything for a payroll run; anything longer is a typo. */
const MAX_DAYS = 366;

export async function POST(request: Request) {
  const user = await appUser();
  if (user?.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });

  const body = (await request.json().catch(() => null)) as { from?: string; to?: string } | null;
  const from = body?.from || "";
  const to = body?.to || "";
  if (!isDay(from) || !isDay(to)) return NextResponse.json({ error: "Pick a from and a to date." }, { status: 400 });
  if (from > to) return NextResponse.json({ error: "From must be on or before To." }, { status: 400 });
  if (daySpan(from, to) > MAX_DAYS) return NextResponse.json({ error: `Ranges longer than ${MAX_DAYS} days are refused.` }, { status: 400 });

  const settings = readSettings();
  if (settings.payroll.ratePerMention === null) {
    return NextResponse.json({ error: "Set the £ per five-star review before calculating." }, { status: 400 });
  }
  if (!shopifyConfigured()) {
    return NextResponse.json({ error: "Shopify is not configured on the server (SHOPIFY_STORE, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET)." }, { status: 503 });
  }

  const roster = readRoster();
  const ranking = rankArtists(deriveReviews(readWorkspace().reviews, roster, settings), dayRange(from, to));

  try {
    const [posTable, influencerTable] = await Promise.all([
      shopifyql(posNetSalesQuery(from, to)),
      shopifyql(influencerDiscountsQuery(from, to)),
    ]);
    const pos = staffAmounts(posTable, "assisting_staff_member_name", "net_sales");
    const influencer = staffAmounts(influencerTable, "staff_member_name", "discounts");
    const result = computeBonuses({
      pos: pos.rows,
      influencer: influencer.rows,
      mentions: ranking.rows.map((row) => ({ artist: row.artist, fiveStar: starsAt(row, 5) })),
      mapping: mappingFromRoster(roster.artists, settings.payroll.noArtist),
      ratePerMention: settings.payroll.ratePerMention,
    });
    if (influencer.unattributed) {
      result.warnings.unshift(`£${Math.abs(influencer.unattributed).toFixed(2)} of influencer discounts had no staff member on the order and is not paid to anyone.`);
    }
    return NextResponse.json({
      from,
      to,
      generatedAt: new Date().toISOString(),
      ratePerMention: settings.payroll.ratePerMention,
      sources: {
        pos: { rows: pos.rows.length, unattributed: pos.unattributed },
        influencer: { rows: influencer.rows.length, unattributed: influencer.unattributed },
        reviews: { artists: ranking.artists, mentions: ranking.mentions },
      },
      result,
    });
  } catch (error) {
    // The upstream message is shown as-is: a ShopifyQL parse error or an expired
    // app secret is exactly what the owner needs to read. Secrets never appear in them.
    return NextResponse.json({ error: error instanceof Error ? error.message : "Calculation failed." }, { status: 502 });
  }
}
