import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { sentimentFor, topicsFor } from "@/lib/review-classify";

export async function GET() {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const workspace = readWorkspace();
  // Sentiment and topics are stored at sync time, so classifier improvements
  // would otherwise never reach already-synced reviews. Recomputing here makes
  // them retroactive; a few hundred regex passes per request is negligible.
  return NextResponse.json({
    ...workspace,
    reviews: workspace.reviews.map((review) => ({ ...review, sentiment: sentimentFor(review.text, review.rating), topics: topicsFor(review.text) })),
  });
}
