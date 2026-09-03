import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { appUser, isSameOrigin } from "@/lib/app-auth";
import { googleAuthUrl, STATE_COOKIE } from "@/lib/google-auth";

export async function GET(request: Request) {
  // State-changing on a GET: it mints OAuth state and sets a cookie. `sameSite:
  // "lax"` sends the session on a cross-site top-level navigation, so any page
  // linking here could start the flow on the owner's behalf and land them on a
  // consent screen they did not ask for.
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-site request refused." }, { status: 403 });
  // Any signed-in member could otherwise connect THEIR OWN Google account and
  // have business-profile (the highest-ranked source) overwrite the shared data.
  if ((await appUser())?.role !== "admin") return NextResponse.redirect(new URL("/login", request.url));
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return NextResponse.redirect(new URL("/?google=missing-config", request.url));
  }

  const state = crypto.randomBytes(24).toString("hex");
  const response = NextResponse.redirect(googleAuthUrl(new URL(request.url).origin, state));
  response.cookies.set(STATE_COOKIE, state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 600, path: "/" });
  return response;
}
