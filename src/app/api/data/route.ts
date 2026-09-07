import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { readRoster } from "@/lib/artists";
import { readSettings } from "@/lib/settings";
import { deriveReviews } from "@/lib/derive";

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
    reviews: deriveReviews(workspace.reviews, roster, settings),
    // The owner's own lists, so the client renders their decisions rather than
    // a copy of them kept in one browser's localStorage.
    topics: settings.topics.map((topic) => topic.name),
    rewardShortlist: settings.rewardShortlist,
    sentimentRules: settings.sentiment,
    // The workspace's own landing filter and time window, so a new member sees
    // what the owner chose rather than what one browser remembered.
    view: settings.view,
    overriddenIds: Object.keys(settings.overrides),
    // Where "Reply on Google" goes, per branch. Owner-supplied, see settings.ts.
    reviewPanels: settings.reviewPanels,
    /** The line every drafted reply closes on. Owner's choice, see settings.ts. */
    replySignOff: settings.replySignOff,
    /**
     * Studios the owner has configured, whether or not one has ever synced.
     *
     * `locations` above comes from workspace.json, which only a sync writes, so
     * a studio added from Settings had no sidebar row, no filter entry and no
     * reply-state count until someone paid for a run. It exists the moment it
     * is added now, showing zero reviews - which is true, and better than
     * being invisible.
     */
    configuredLocations: Object.entries(settings.placeIds).map(([name, placeId]) => ({
      name,
      placeId,
      tone: settings.tones[name] || "all",
    })),
  });
}
