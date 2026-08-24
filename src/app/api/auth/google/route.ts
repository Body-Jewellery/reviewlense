import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { googleAuthUrl, STATE_COOKIE } from "@/lib/google-auth";

export async function GET(request: Request) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return NextResponse.redirect(new URL("/?google=missing-config", request.url));
  }

  const state = crypto.randomBytes(24).toString("hex");
  const response = NextResponse.redirect(googleAuthUrl(new URL(request.url).origin, state));
  response.cookies.set(STATE_COOKIE, state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 600, path: "/" });
  return response;
}
