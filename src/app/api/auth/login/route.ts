import { NextResponse } from "next/server";
import {
  APP_COOKIE,
  authenticate,
  clearLoginFailures,
  clientIp,
  isSameOrigin,
  loginRetryAfterMs,
  recordLoginFailure,
  sessionCookieOptions,
  signValue,
} from "@/lib/app-auth";

export async function POST(request: Request) {
  // Login CSRF: without this a cross-site page can POST credentials it controls
  // and leave the owner signed in as someone else's account.
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-site request refused." }, { status: 403 });

  const body = await request.json().catch(() => null) as { email?: string; password?: string } | null;
  const email = body?.email?.trim().toLowerCase();
  const password = body?.password || "";
  if (!email || !password) return NextResponse.json({ error: "Enter your email and password." }, { status: 400 });

  // Throttled per email and per client IP - see the sliding window in app-auth.
  // The counter that used to live here was per-email only, so spraying one
  // password across every address cost nothing.
  const ip = clientIp(request);
  const wait = loginRetryAfterMs(email, ip);
  if (wait > 0) {
    const minutes = Math.ceil(wait / 60_000);
    return NextResponse.json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` }, { status: 429 });
  }

  const user = authenticate(email, password);
  if (!user) {
    recordLoginFailure(email, ip);
    return NextResponse.json({ error: "Incorrect email or password." }, { status: 401 });
  }
  clearLoginFailures(email);

  const response = NextResponse.json({ ok: true });
  response.cookies.set(APP_COOKIE, signValue({ email: user.email, issuedAt: Date.now() }), sessionCookieOptions());
  return response;
}
