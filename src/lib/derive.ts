import type { StoredReview } from "./store";
import { sentimentFor, topicsFor } from "./review-classify";
import { matchArtists, readRoster } from "./artists";
import { readSettings } from "./settings";

/**
 * Attach the derived fields to stored reviews.
 *
 * Sentiment, topics and artists are recomputed on read rather than frozen at
 * sync time, so improvements to the roster or the topic rules apply to the
 * whole stored corpus instead of to future syncs alone. `artists` is never
 * written to the volume at all - it exists only on the way out.
 *
 * This lives here rather than inside the /data route because /sync returns the
 * same reviews to the same client. While only /data derived them, a sync handed
 * the dashboard 496 reviews with no `artists` field, so every artist panel and
 * the Priority filter - `rating === 5 && an artist named` - dropped to zero
 * until the next page load called /data and put them back.
 *
 * Pass the roster and settings in when the caller already holds them; otherwise
 * they are read once per call, not once per review.
 */
export function deriveReviews(
  reviews: StoredReview[],
  roster = readRoster(),
  settings = readSettings(),
): StoredReview[] {
  return reviews.map((review) => ({
    ...review,
    // A human correction outranks the rules. Without this a misclassified
    // review could only be fixed by a code deploy.
    sentiment: settings.overrides[String(review.id)] || sentimentFor(review.text, review.rating, settings.sentiment),
    topics: topicsFor(review.text, settings.topics),
    artists: matchArtists(review.text, roster, review.studio),
  }));
}
