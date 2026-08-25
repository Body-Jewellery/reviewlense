import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { encryptSession, googleSession, SESSION_COOKIE } from "@/lib/google-auth";
import { writeWorkspace } from "@/lib/store";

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

function branchName(title: string) {
  const lower = title.toLowerCase();
  for (const branch of ["Oxford Street", "Liverpool", "Bluewater", "Trafford", "Edinburgh"]) {
    if (lower.includes(branch.toLowerCase())) return branch;
  }
  return title;
}

export async function POST() {
  const session = await googleSession();
  if (!session) return NextResponse.json({ error: "Connect the Google account that manages Tish Lyon before syncing." }, { status: 401 });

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
  const locations = [];
  for (const account of accounts.accounts || []) {
    if (!account.name) continue;
    const locationsResponse = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?pageSize=100&readMask=name,title,metadata,storeCode`, { headers, cache: "no-store" });
    if (!locationsResponse.ok) continue;
    const locationData = await locationsResponse.json() as { locations?: Array<{ name?: string; title?: string; metadata?: { mapsUri?: string } }> };
    for (const location of locationData.locations || []) {
      if (!location.name) continue;
      let pageToken = "";
      let totalReviewCount = 0;
      let averageRating = 0;
      do {
        const query = new URLSearchParams({ pageSize: "50", orderBy: "updateTime desc" });
        if (pageToken) query.set("pageToken", pageToken);
        const reviewsResponse = await fetch(`https://mybusiness.googleapis.com/v4/${location.name}/reviews?${query}`, { headers, cache: "no-store" });
        if (!reviewsResponse.ok) return NextResponse.json({ error: `Google could not load reviews for ${location.title || location.name}.` }, { status: reviewsResponse.status });
        const reviewData = await reviewsResponse.json() as { reviews?: Array<{ name?: string; starRating?: string; comment?: string; updateTime?: string; reviewer?: { displayName?: string } }>; averageRating?: number; totalReviewCount?: number; nextPageToken?: string };
        totalReviewCount = reviewData.totalReviewCount || totalReviewCount;
        averageRating = reviewData.averageRating || averageRating;
        pageToken = reviewData.nextPageToken || "";
        for (const review of reviewData.reviews || []) {
        const text = review.comment || "";
        const rating = ({ ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 } as Record<string, number>)[review.starRating || ""] || 0;
          reviews.push({
          id: review.name || `${location.name}-${review.updateTime}`,
          studio: branchName(location.title || "Google Business Profile location"),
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
      } while (pageToken);
      locations.push({ name: branchName(location.title || "Tish Lyon location"), count: totalReviewCount, averageRating, tone: "coral", business: "Tish Lyon", url: location.metadata?.mapsUri || "" });
    }
  }

  const payload = { reviews, locations, syncedAt: new Date().toISOString(), source: "business-profile" };
  writeWorkspace({ reviews, locations, syncedAt: payload.syncedAt });
  return NextResponse.json(payload);
}
