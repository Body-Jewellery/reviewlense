import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { sentimentFor, topicsFor } from "@/lib/review-classify";
import { matchArtists, readRoster } from "@/lib/artists";

export async function GET() {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const workspace = readWorkspace();
  // Sentiment, topics and artists are all derived, so they are recomputed on read
  // rather than only at sync time. That makes improvements retroactive across the
  // whole stored corpus instead of applying to future syncs alone.
  const roster = readRoster();
  return NextResponse.json({
    ...workspace,
    reviews: workspace.reviews.map((review) => ({
      ...review,
      sentiment: sentimentFor(review.text, review.rating),
      topics: topicsFor(review.text),
      artists: matchArtists(review.text, roster, review.studio),
    })),
  });
}
