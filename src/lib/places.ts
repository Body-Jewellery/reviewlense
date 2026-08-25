import { topicsFor, sentimentFor } from "./review-classify";

export type PlaceReview = {
  id: string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  dateISO?: string;
  rating: number;
  text: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
  googleMapsUrl: string;
};

export type PlaceLocation = { name: string; count: number; tone: string; business: string; url: string; averageRating: number };

const BRANCH_TONES: Record<string, string> = {
  "Oxford Street": "coral",
  Liverpool: "blue",
  Bluewater: "green",
  Trafford: "gold",
  Edinburgh: "coral",
};

function branchName(title: string) {
  const lower = title.toLowerCase();
  for (const branch of Object.keys(BRANCH_TONES)) {
    if (lower.includes(branch.toLowerCase())) return branch;
  }
  return title;
}

function initialsFor(name: string) {
  return name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase() || "GB";
}

export async function fetchPlacesReviews(): Promise<{ reviews: PlaceReview[]; locations: PlaceLocation[] } | null> {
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

  const reviews: PlaceReview[] = [];
  const locations: PlaceLocation[] = [];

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
    const studio = branchName(title);
    const tone = BRANCH_TONES[studio] || "coral";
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
        date: review.publishTime ? new Date(review.publishTime).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "Recently",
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
      tone,
      business: "Tish Lyon",
      url: mapsUrl,
      averageRating: data.rating || 0,
    });
  }));

  return { reviews, locations };
}
