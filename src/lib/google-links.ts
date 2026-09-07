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
 * - `google.com/search?q=...#lrd=0x0:<cid>,1,,,`  opens the PUBLIC reviews
 *   overlay for the branch. Verified in a browser. Not the owner one.
 * - `google.com/search?q=...#mpd=~<id>/customers/reviews`  the owner's own
 *   reviews panel, with "Reply to reviews" and All / Replied / Unreplied.
 *   Copied from the owner's address bar with that panel open. The `<id>` is
 *   NOT the Maps feature id - Oxford Street's cid converts to
 *   10565990628839179907 and its panel id is 14265374027253885370 - so it
 *   cannot be derived from anything the actor returns. It has to be supplied
 *   per branch, which is what the Settings row is for.
 */

/** Google's own documented reviews screen. Every branch, not one. */
export const GOOGLE_BUSINESS_REVIEWS = "https://business.google.com/reviews";

/**
 * The owner's reviews panel URL, as Google puts it in the address bar, with the
 * tracking parameters stripped. Returns "" for anything that is not that.
 *
 * The owner pastes a URL into Settings and other members click the result, so
 * this is a trust boundary: only `www.google.com/search` with exactly the
 * `#mpd=~<digits>/customers/reviews` fragment survives, and only `q` is kept
 * from the query string. Everything else Chrome appends - rlz, oq, gs_lcrp,
 * sxsrf, ei, ved and the rest - is dropped, because it is session noise and
 * because it would put one person's browser fingerprint in a shared link.
 */
export function cleanReviewPanelUrl(pasted: string): string {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    return "";
  }
  if (url.protocol !== "https:" || url.hostname !== "www.google.com" || url.pathname !== "/search") return "";
  const fragment = /^#mpd=~(\d{6,25})\/customers\/reviews$/.exec(url.hash);
  if (!fragment) return "";
  const q = url.searchParams.get("q");
  if (!q || !q.trim()) return "";
  const clean = new URL("https://www.google.com/search");
  clean.searchParams.set("q", q.trim());
  return `${clean.toString()}#mpd=~${fragment[1]}/customers/reviews`;
}

/** The panel id out of a stored panel URL, or "" - shown beside the field so a wrong paste is visible. */
export function reviewPanelId(panelUrl?: string): string {
  const match = /#mpd=~(\d+)\/customers\/reviews$/.exec(panelUrl || "");
  return match ? match[1] : "";
}

/**
 * Where "Reply on Google" goes for one branch.
 *
 * The stored owner panel when the owner has supplied one; otherwise a plain
 * Google search for the business and branch, which for a signed-in verified
 * owner shows the profile card whose "All Google reviews" opens the same panel
 * by hand - one click further than the direct link, but never a dead end.
 */
export function ownerReplyUrl(business: string | undefined, studio?: string, panelUrl?: string): string {
  // The cleaned value, not the argument. Returning the argument passed
  // userinfo, a non-443 port and a mixed-case host straight through to a link
  // other members click; cleanReviewPanelUrl rebuilds from a literal origin.
  const clean = panelUrl ? cleanReviewPanelUrl(panelUrl) : "";
  if (clean) return clean;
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
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    // decodeURIComponent throws URIError on a malformed escape - verified with
    // query_place_id=%E0%A4%A. This is read from stored data on a path that a
    // workspace read will sit on, and readWorkspace's catch returns an EMPTY
    // workspace, which persist() would then merge into and write back. One bad
    // character in one URL must not be able to empty the corpus.
    return "";
  }
}

/**
 * A pasted Google Place ID, or "".
 *
 * Deliberately not a `ChIJ`-and-27-characters rule. Google's own page
 * (developers.google.com/maps/documentation/places/web-service/place-id,
 * fetched 04 Sep 2026) shows both `ChIJ` and `GhIJ` prefixes and says ids
 * "vary in length with no maximum specified", so a prefix-and-length regex
 * would reject valid ids.
 *
 * What it does enforce, because the value ends up in a URL and in a billed
 * actor input: URL-safe characters only, a length band, and a non-digit first
 * character. That last clause is the one that earns its place - the reviews
 * panel id in the other paste is all digits (14265374027253885370), and
 * pasting the two the wrong way round is the likeliest mistake there is.
 */
export function cleanPlaceId(pasted: string): string {
  const value = (pasted || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{9,299}$/.test(value)) return "";
  return value;
}

/**
 * A branch name guessed from the panel URL's search text.
 *
 * The owner searched for the studio, so `q` holds the business name plus the
 * branch plus whatever else they typed. Business words and search noise come
 * out, the rest is the branch. Measured against the owner's five real URLs:
 * right for Oxford Street, Liverpool, Bluewater and Edinburgh; "trafford
 * centre reviews" yields "Trafford Centre" against a stored "Trafford". So
 * this pre-fills an editable field rather than deciding anything.
 */
const NAME_NOISE = new Set(["reviews", "review", "piercing", "jewellery", "jewelry", "studio", "uk", "google"]);

export function branchNameFromPanelUrl(panelUrl: string, business = "Tish Lyon"): string {
  let q = "";
  try {
    q = new URL(panelUrl.trim()).searchParams.get("q") || "";
  } catch {
    return "";
  }
  const drop = new Set([...business.toLowerCase().split(/\s+/).filter(Boolean), ...NAME_NOISE]);
  const words = q
    .toLowerCase()
    .split(/[^a-z0-9']+/i)
    .filter((word) => word && !drop.has(word));
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
