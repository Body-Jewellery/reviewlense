import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { encryptSession, googleSession, SESSION_COOKIE } from "@/lib/google-auth";

function sentimentFor(text: string) {
  const lower = text.toLowerCase();
  const negativeWords = ["bad", "late", "rude", "poor", "awful", "unhappy", "waited", "disappointed"];
  const positiveWords = ["amazing", "excellent", "incredible", "lovely", "great", "clean", "professional", "friendly", "beautiful"];
  if (negativeWords.some((word) => lower.includes(word))) return "Negative" as const;
  if (positiveWords.some((word) => lower.includes(word))) return "Positive" as const;
  return "Neutral" as const;
}

function topicsFor(text: string) {
  const lower = text.toLowerCase();
  const topics: string[] = [];
  if (/clean|hygiene|sterile|safe/.test(lower)) topics.push("Hygiene & safety");
  if (/aftercare|heal|healing/.test(lower)) topics.push("Aftercare");
  if (/jewell?ery|gold|silver|ring|stud/.test(lower)) topics.push("Jewellery selection");
  if (/artist|piercer|piercing|staff|team/.test(lower)) topics.push("Artist experience");
  return topics;
}

type PublicLocation = { name: string; url?: string };

export async function POST(request: Request) {
  const session = await googleSession();
  if (!session && process.env.GOOGLE_MAPS_API_KEY) {
    const body = await request.json() as { locations?: PublicLocation[] };
    const reviews = [];
    for (const location of body.locations || []) {
      const response = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": process.env.GOOGLE_MAPS_API_KEY, "X-Goog-FieldMask": "places.id,places.displayName,places.googleMapsUri,reviews" },
        body: JSON.stringify({ textQuery: location.name, languageCode: "en" }),
        cache: "no-store",
      });
      if (!response.ok) return NextResponse.json({ error: `Public Google Places search failed for ${location.name}. Check Places API (New) and the API key.` }, { status: response.status });
      const data = await response.json() as { places?: Array<{ id?: string; displayName?: { text?: string }; googleMapsUri?: string; reviews?: Array<{ name?: string; rating?: number; text?: { text?: string }; publishTime?: string; authorAttribution?: { displayName?: string } }> }> };
      const place = data.places?.[0];
      for (const review of place?.reviews || []) {
        const text = review.text?.text || "";
        reviews.push({ id: review.name || `${place?.id}-${review.publishTime}`, studio: place?.displayName?.text || location.name, initials: (place?.displayName?.text || location.name).split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase(), author: review.authorAttribution?.displayName || "Google reviewer", date: review.publishTime ? new Date(review.publishTime).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "Recently", rating: review.rating || 0, text, sentiment: sentimentFor(text), topics: topicsFor(text), googleMapsUrl: place?.googleMapsUri || location.url || "" });
      }
    }
    return NextResponse.json({ reviews, syncedAt: new Date().toISOString(), source: "public-places" });
  }
  if (!session) return NextResponse.json({ error: "Add GOOGLE_MAPS_API_KEY to track public businesses, or connect a managed Business Profile account." }, { status: 401 });

  let accessToken = session.accessToken;
  if (session.expiresAt < Date.now() + 60_000 && session.refreshToken) {
    const refreshResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID || "", client_secret: process.env.GOOGLE_CLIENT_SECRET || "", refresh_token: session.refreshToken, grant_type: "refresh_token" }), cache: "no-store" });
    if (refreshResponse.ok) {
      const refreshed = await refreshResponse.json() as { access_token?: string; expires_in?: number };
      if (refreshed.access_token) {
        accessToken = refreshed.access_token;
        (await cookies()).set(SESSION_COOKIE, encryptSession({ accessToken, refreshToken: session.refreshToken, expiresAt: Date.now() + (refreshed.expires_in || 3600) * 1000 }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" });
      }
    }
  }
  const headers = { Authorization: `Bearer ${accessToken}` };
  const accountsResponse = await fetch("https://mybusinessaccountmanagement.googleapis.com/v1/accounts", { headers, cache: "no-store" });
  if (!accountsResponse.ok) return NextResponse.json({ error: "Google could not return your Business Profile accounts. Check that Business Profile API access is enabled." }, { status: accountsResponse.status });
  const accounts = await accountsResponse.json() as { accounts?: Array<{ name?: string }> };
  const reviews = [];
  for (const account of accounts.accounts || []) {
    if (!account.name) continue;
    const locationsResponse = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?pageSize=100&readMask=name,title,metadata,storeCode`, { headers, cache: "no-store" });
    if (!locationsResponse.ok) continue;
    const locations = await locationsResponse.json() as { locations?: Array<{ name?: string; title?: string; metadata?: { mapsUri?: string } }> };
    for (const location of locations.locations || []) {
      if (!location.name) continue;
      const reviewsResponse = await fetch(`https://mybusiness.googleapis.com/v4/${location.name}/reviews?pageSize=50&orderBy=updateTime%20desc`, { headers, cache: "no-store" });
      if (!reviewsResponse.ok) continue;
      const reviewData = await reviewsResponse.json() as { reviews?: Array<{ name?: string; starRating?: string; comment?: string; createTime?: string; updateTime?: string; reviewer?: { displayName?: string } }> };
      for (const review of reviewData.reviews || []) {
        const text = review.comment || "";
        const rating = ({ ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 } as Record<string, number>)[review.starRating || ""] || 0;
        reviews.push({
          id: review.name || `${location.name}-${review.updateTime}`,
          studio: location.title || "Google Business Profile location",
          initials: (location.title || "GB").split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase(),
          author: review.reviewer?.displayName || "Google reviewer",
          date: review.updateTime ? new Date(review.updateTime).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "Recently",
          rating,
          text,
          sentiment: sentimentFor(text),
          topics: topicsFor(text),
          googleMapsUrl: location.metadata?.mapsUri || "",
        });
      }
    }
  }

  return NextResponse.json({ reviews, syncedAt: new Date().toISOString() });
}
