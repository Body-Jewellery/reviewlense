import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { APP_COOKIE, APP_STATE_COOKIE, isAllowed, signValue } from "@/lib/app-auth";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = url.origin;
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieStore = await cookies();
  if (!code || !state || state !== cookieStore.get(APP_STATE_COOKIE)?.value) {
    return NextResponse.redirect(`${origin}/login?error=state`);
  }
  cookieStore.delete(APP_STATE_COOKIE);

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
      code,
      grant_type: "authorization_code",
      redirect_uri: process.env.APP_REDIRECT_URI || `${origin}/api/auth/app/callback`,
    }),
    cache: "no-store",
  });
  if (!tokenResponse.ok) return NextResponse.redirect(`${origin}/login?error=token`);
  const tokens = await tokenResponse.json() as { access_token?: string };
  if (!tokens.access_token) return NextResponse.redirect(`${origin}/login?error=token`);

  const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${tokens.access_token}` }, cache: "no-store" });
  if (!profileResponse.ok) return NextResponse.redirect(`${origin}/login?error=profile`);
  const profile = await profileResponse.json() as { email?: string; email_verified?: boolean };
  if (!profile.email || !profile.email_verified) return NextResponse.redirect(`${origin}/login?error=noemail`);

  if (!isAllowed(profile.email)) return NextResponse.redirect(`${origin}/login?denied=${encodeURIComponent(profile.email)}`);

  const response = NextResponse.redirect(origin);
  response.cookies.set(APP_COOKIE, signValue({ email: profile.email.toLowerCase(), issuedAt: Date.now() }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" });
  return response;
}
