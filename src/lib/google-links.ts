/**
 * Links out to Google.
 *
 * The important limitation, established by probing rather than assumed:
 * **Google publishes no per-review reply deeplink.** A review's own URL - the
 * `/maps/reviews/data=...` one the actor returns - is the public view of that
 * review and carries no owner controls even when the owner is signed in. So a
 * reply cannot be opened straight onto one review; the owner has to land on a
 * reviews surface and find it.
 *
 * What was checked, on 04 Sep 2026:
 * - `search.google.com/local/reviews?placeid=...`  404. Does not exist.
 * - `search.google.com/local/writereview?placeid=...`  302 to sign-in, but that
 *   is the customer's "leave a review" flow, not the owner's reply flow.
 * - `business.google.com/reviews`  302 to sign-in with `service=lbc`. This is
 *   the surface Google documents at support.google.com/business/answer/3474050
 *   ("Read reviews", then the Reply icon). Not scoped to a branch.
 * - `google.com/search?q=<business> <branch>`  200, and for a verified owner
 *   this renders the profile panel with "Reply to reviews" and All / Replied /
 *   Unreplied tabs. Scoped to the branch, which is one fewer step.
 *
 * The search URL is used because it lands on the right studio. The documented
 * dashboard is the fallback for when a search does not resolve to the profile.
 */

/** Google's own documented reviews screen. Every branch, not one. */
export const GOOGLE_BUSINESS_REVIEWS = "https://business.google.com/reviews";

/**
 * The owner's reply surface for one branch.
 *
 * A plain Google search for the business and branch, which is what renders the
 * panel with "Reply to reviews" for a signed-in verified owner. Falls back to
 * the business name alone when the branch is the all-studios pseudo-value.
 */
export function ownerReplyUrl(business: string | undefined, studio?: string): string {
  const parts = [business || "Tish Lyon"];
  if (studio && studio !== "All studios") parts.push(studio);
  return `https://www.google.com/search?q=${encodeURIComponent(parts.join(" "))}`;
}

/**
 * The place id Google knows this branch by, read out of the maps URL the actor
 * returns rather than from PLACE_IDS - that is server-only, and this runs in the
 * browser. Returns "" when the URL carries no id.
 */
export function placeIdFrom(googleMapsUrl?: string): string {
  if (!googleMapsUrl) return "";
  const match = /[?&]query_place_id=([^&#]+)/.exec(googleMapsUrl);
  return match ? decodeURIComponent(match[1]) : "";
}
