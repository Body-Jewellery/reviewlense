import { NextResponse } from "next/server";
import { APP_COOKIE, isSameOrigin, sessionCookieOptions } from "@/lib/app-auth";

export async function POST(request: Request) {
  // Any page on the internet could POST here and sign the owner out mid-shift.
  // `sameSite: "lax"` does not help: clearing a cookie needs no cookie sent.
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-site request refused." }, { status: 403 });

  const response = NextResponse.json({ ok: true });
  // Not gated on appUser(): the whole job is to clear a cookie, and an expired
  // or revoked session is exactly when clearing it matters most.
  //
  // Deleted with the options it was set with. `cookies.delete()` emitted no
  // Path attribute, and RFC 6265's default-path is the directory of the request
  // URI - /api/auth - which does not match the cookie the login route stores at
  // "/". A deletion that misses its target leaves the session usable.
  response.cookies.set(APP_COOKIE, "", { ...sessionCookieOptions(), maxAge: 0 });
  return response;
}
