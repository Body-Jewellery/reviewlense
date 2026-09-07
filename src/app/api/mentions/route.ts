import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { readRoster } from "@/lib/artists";
import { readSettings } from "@/lib/settings";
import { deriveReviews } from "@/lib/derive";
import { dayRange, rankArtists, starsAt } from "@/lib/mentions";

/**
 * The "Most mentioned artists" ranking as JSON, for the payroll bonus tool
 * (APR). Same function as the dashboard panel, so the two agree to the review.
 *
 * `from` and `to` are yyyy-mm-dd London calendar days, inclusive at both ends;
 * omit either for an open range. Every studio is counted - the bonus is per
 * artist, not per branch.
 *
 * Reads the volume (reviews, roster, settings), so never cached: a roster edit
 * must change the next answer.
 */
export const dynamic = "force-dynamic";

/** A real calendar day, not merely four-two-two digits: 2026-02-31 is refused. */
function isDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function GET(request: Request) {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const from = params.get("from") || "";
  const to = params.get("to") || "";
  for (const [name, value] of [["from", from], ["to", to]] as const) {
    if (value && !isDay(value)) return NextResponse.json({ error: `${name} must be a yyyy-mm-dd date.` }, { status: 400 });
  }

  // Derived on read, like /api/data: artists come from the live roster.
  const reviews = deriveReviews(readWorkspace().reviews, readRoster(), readSettings());
  const ranking = rankArtists(reviews, dayRange(from, to));
  return NextResponse.json({
    from,
    to,
    artists: ranking.artists,
    mentions: ranking.mentions,
    rows: ranking.rows.map((row) => ({
      artist: row.artist,
      mentions: row.count,
      fiveStar: starsAt(row, 5),
      stars: row.stars,
    })),
  });
}
