import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readRoster, writeRoster } from "@/lib/artists";
import { readSettings, writeSettings } from "@/lib/settings";
import { applyMappingDecisions } from "@/lib/bonus";

/**
 * The who-is-who table's Save button. One request carries every decision, and
 * the roster and the no-artist list are written together, so a Shopify name
 * ends up in exactly one place: on one artist, on the no-artist list, or
 * nowhere (undecided).
 *
 * decisions: Shopify staff name -> roster artist name, null for "no review
 * bonus", or "" to forget a previous decision.
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const user = await appUser();
  if (user?.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });

  const body = (await request.json().catch(() => null)) as { decisions?: Record<string, unknown> } | null;
  if (!body?.decisions || typeof body.decisions !== "object" || Array.isArray(body.decisions)) {
    return NextResponse.json({ error: "Nothing to save." }, { status: 400 });
  }
  const decisions: Record<string, string | null> = {};
  for (const [staff, decision] of Object.entries(body.decisions)) {
    if (!staff.trim()) continue;
    if (decision === null || typeof decision === "string") decisions[staff.trim()] = decision === null ? null : decision.trim();
  }

  const roster = readRoster();
  const settings = readSettings();
  const applied = applyMappingDecisions(roster.artists, settings.payroll.noArtist, decisions);
  if (applied.unknownArtists.length) {
    return NextResponse.json({ error: `Not on the roster: ${applied.unknownArtists.join(", ")}. Add the artist in Settings first.` }, { status: 400 });
  }
  roster.artists = applied.artists;
  writeRoster(roster);
  settings.payroll.noArtist = applied.noArtist;
  writeSettings(settings);
  return NextResponse.json({ roster: readRoster(), payroll: readSettings().payroll });
}
