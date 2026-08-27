import { topicsFor, sentimentFor } from "./review-classify";
import { BUSINESS_NAME, branchName, formatDate, initialsFor, toneFor } from "./branches";
import type { StoredLocation, StoredReview } from "./store";

/**
 * Places API (New) caps reviews at 5 per place with no pagination, so this is a
 * preview source only. Apify or Business Profile supply the full history.
 */
export async function fetchPlacesReviews(): Promise<{ reviews: StoredReview[]; locations: StoredLocation[] } | null> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  const raw = process.env.PLACE_IDS;
  if (!key || !raw) return null;
  let places: Record<string, string>;
  try {
    places = JSON.parse(raw) as Record<string, string>;
  } catch {
    return null;
  }
  const entries = Object.entries(places).filter(([, id]) => id);
  if (!entries.length) return null;

  const reviews: StoredReview[] = [];
  const locations: StoredLocation[] = [];

  await Promise.all(entries.map(async ([branch, placeId]) => {
    const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?fields=reviews,rating,userRatingCount,displayName,googleMapsUri&key=${encodeURIComponent(key)}`;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json() as {
      displayName?: { text?: string };
      rating?: number;
      userRatingCount?: number;
      googleMapsUri?: string;
      reviews?: Array<{
        name?: string;
        rating?: number;
        text?: { text?: string };
        authorAttribution?: { displayName?: string };
        publishTime?: string;
      }>;
    };
    const title = data.displayName?.text || branch;
    const resolved = branchName(title);
    const studio = resolved === title ? branch : resolved;
    const mapsUrl = data.googleMapsUri || "";
    for (const review of data.reviews || []) {
      const text = review.text?.text || "";
      if (!text) continue;
      const author = review.authorAttribution?.displayName || "Google reviewer";
      reviews.push({
        id: review.name || `${placeId}-${review.publishTime}`,
        studio,
        initials: initialsFor(author),
        author,
        date: formatDate(review.publishTime),
        dateISO: review.publishTime,
        rating: review.rating || 0,
        text,
        sentiment: sentimentFor(text, review.rating),
        topics: topicsFor(text),
        googleMapsUrl: mapsUrl,
      });
    }
    locations.push({
      name: studio,
      count: data.userRatingCount || 0,
      tone: toneFor(studio),
      business: BUSINESS_NAME,
      url: mapsUrl,
      averageRating: data.rating || 0,
    });
  }));

  return { reviews, locations };
}
