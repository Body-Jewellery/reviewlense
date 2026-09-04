import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { confirmedDistinct, discoverArtists, duplicateSuggestions, mergeSeed, readRoster, unevidencedTerms } from "@/lib/artists";

/**
 * Never cached - it counts against files the owner can change at any moment.
 */
export const dynamic = "force-dynamic";

/**
 * How many roster decisions are waiting, as counts only.
 *
 * This exists because the panel could not prompt anyone to open it. The
 * suggestion count lived inside the Artists modal, so the only way to learn
 * that three names needed a decision was to go and look - and one-mention
 * names were hidden behind a toggle on top of that. A real artist could sit
 * unconfirmed indefinitely with nothing on screen saying so.
 *
 * Deliberately separate from /api/sync/status, which is the other admin-only
 * call made on page load: that one reaches out to Apify, so a slow or failing
 * external API would take this badge down with it. Counts derived from local
 * files should not depend on a third party being up.
 *
 * Counts only, no excerpts - the full payload is 3.7 KB against 22 bytes, and
 * the reviews behind a suggestion are only needed once the panel is open.
 * Measured cost of the discovery pass: 11 ms over 465 reviews, 40 ms over 1,860,
 * which is cheap enough to run per request rather than cache and risk staleness.
 */
export async function GET() {
  if ((await appUser())?.role !== "admin") {
    return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  }

  const roster = readRoster();
  const reviews = readWorkspace().reviews.map((review) => ({
    text: review.text,
    studio: review.studio,
    author: review.author,
    date: review.date,
  }));

  // Two thresholds, kept apart because the breakdown reads better split: names
  // seen twice, and names seen exactly once. The panel now shows both by
  // default - it used to hide the one-mention names behind a text link while
  // this badge counted them, so the badge read 15 over a list showing 0.
  // Reporting only the >=2 figure is what made a real artist invisible: Paige
  // was named in six reviews and scored one under the old grammar, so she sat
  // below the cut with nothing indicating she existed.
  const atTwo = discoverArtists(reviews, roster, 2).length;
  const atOne = discoverArtists(reviews, roster, 1).length;

  return NextResponse.json({
    artists: roster.artists.length,
    /** Names found in reviews, not on the roster, seen at least twice. */
    suggestions: atTwo,
    /** Names seen exactly once. Shown in the panel like any other suggestion. */
    mentionedOnce: Math.max(0, atOne - atTwo),
    /** Roster pairs similar enough to be one person and not yet settled. */
    duplicates: duplicateSuggestions(roster).length,
    /** Pairs already judged to be two different people. */
    settled: confirmedDistinct(roster).length,
    /** Roster terms that occur in no review, so they can never match. */
    unevidenced: unevidencedTerms(roster, reviews).length,
    /**
     * A dry run of the seed merge: what applying it WOULD add, without applying
     * it. mergeSeed returns the result without writing, so this costs a clone
     * and no side effect.
     *
     * Here because the button was a dead control once the seed had been
     * applied - it stayed offered, said nothing, and did nothing when pressed.
     * A control whose effect nobody can see is the defect class this audit has
     * been removing, so it should not have survived in the fix for another one.
     */
    seedWouldAdd: (() => {
      const dry = mergeSeed(roster);
      return { artists: dry.addedArtists.length, aliases: dry.addedAliases.length };
    })(),
  });
}
