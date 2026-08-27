import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { callbackUrl, encryptSession, SESSION_COOKIE, STATE_COOKIE } from "@/lib/google-auth";
import { cookies } from "next/headers";

export async function GET(request: Request) {
  const url = new URL(request.url);
  if ((await appUser())?.role !== "admin") return NextResponse.redirect(new URL("/login", url.origin));
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieStore = await cookies();
  const expectedState = cookieStore.get(STATE_COOKIE)?.value;
  const redirect = (status: string) => NextResponse.redirect(new URL(`/?google=${status}`, url.origin));

  if (!code || !state || !expectedState || state !== expectedState) return redirect("invalid-state");

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID || "", client_secret: process.env.GOOGLE_CLIENT_SECRET || "", redirect_uri: callbackUrl(url.origin), grant_type: "authorization_code" }),
    cache: "no-store",
  });
  if (!tokenResponse.ok) return redirect("token-error");

  const token = await tokenResponse.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!token.access_token) return redirect("token-error");
  const response = redirect("connected");
  response.cookies.set(SESSION_COOKIE, encryptSession({ accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() + (token.expires_in || 3600) * 1000 }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" });
  response.cookies.delete(STATE_COOKIE);
  return response;
}
