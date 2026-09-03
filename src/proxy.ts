import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { APP_COOKIE } from "@/lib/app-auth";

/**
 * Default-deny for anything that is not explicitly public.
 *
 * Every route used to hand-roll its own guard - ten routes, ten independent
 * checks - so a new route was public until whoever added it remembered. This
 * inverts that: a path has to be listed below to be reachable without a
 * session cookie, and forgetting to list one fails closed.
 *
 * It is a first gate, not the only one. Each route still calls `appUser()`,
 * because the cookie is only *verified* there: this file runs in the edge
 * runtime and deliberately does no crypto, so it can tell the difference
 * between "no cookie" and "a cookie", never between valid and forged. Treat it
 * as the bouncer on the door, with the real check still inside.
 *
 * Note the file name. In this version of Next the `middleware` convention is
 * deprecated and renamed to `proxy`; `middleware.ts` would silently do nothing.
 */

/** Reachable without a session. Everything else needs one. */
const PUBLIC_PATHS = [
  "/login",
  "/api/auth/login",
  // Clearing a cookie must work with an expired or already-revoked session.
  // Protected by the same-origin check in the route, not by a session.
  "/api/auth/logout",
  // Only the callback. It arrives as Google's cross-site redirect and carries
  // its own state cookie, checked in the route itself.
  //
  // Note the prefix matching below: listing "/api/auth/google" here made the
  // whole subtree public, including /status - which had no guard of its own -
  // and the flow initiator, which only a signed-in admin ever needs.
  "/api/auth/google/callback",
  // The scheduled sync authenticates with CRON_SECRET, timing-safe, in-route.
  "/api/sync",
];

const isPublic = (pathname: string) =>
  PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublic(pathname)) return NextResponse.next();

  // Presence only. Verification needs an HMAC and belongs in the route.
  if (request.cookies.get(APP_COOKIE)?.value) return NextResponse.next();

  // An API call gets JSON it can act on; a page gets sent to the login screen.
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }
  const login = new URL("/login", request.url);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: [
    // Static assets and the icon need no session and would only add latency.
    "/((?!_next/static|_next/image|favicon.ico|icon.svg).*)",
  ],
};
