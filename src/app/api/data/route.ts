import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { sentimentFor, topicsFor } from "@/lib/review-classify";
import { matchArtists, readRoster } from "@/lib/artists";
import { readSettings } from "@/lib/settings";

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

export async function GET() {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const workspace = readWorkspace();
  // Sentiment, topics and artists are all derived, so they are recomputed on read
  // rather than only at sync time. That makes improvements retroactive across the
  // whole stored corpus instead of applying to future syncs alone.
  const roster = readRoster();
  const settings = readSettings();
  return NextResponse.json({
    ...workspace,
    // The roster's own error field used to travel with the workspace, which put
    // Apify's raw response body - token errors included - in front of every
    // signed-in member. Errors are admin-only now.
    errors: user.role === "admin" ? workspace.errors : undefined,
    reviews: workspace.reviews.map((review) => ({
      ...review,
      // A human correction outranks the rules. Without this a misclassified
      // review could only be fixed by a code deploy.
      sentiment: settings.overrides[String(review.id)] || sentimentFor(review.text, review.rating, settings.sentiment),
      topics: topicsFor(review.text, settings.topics),
      artists: matchArtists(review.text, roster, review.studio),
    })),
    // The owner's own lists, so the client renders their decisions rather than
    // a copy of them kept in one browser's localStorage.
    topics: settings.topics.map((topic) => topic.name),
    rewardShortlist: settings.rewardShortlist,
    sentimentRules: settings.sentiment,
    // The workspace's own landing filter and time window, so a new member sees
    // what the owner chose rather than what one browser remembered.
    view: settings.view,
    overriddenIds: Object.keys(settings.overrides),
  });
}
