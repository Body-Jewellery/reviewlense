import { NextResponse } from "next/server";
import { APP_COOKIE, authenticate, signValue } from "@/lib/app-auth";

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60_000;

// ponytail: in-memory, single-instance only; restart clears it. Move to the JSON
// store if this app ever scales past one Railway container.
const attempts = new Map<string, { count: number; lockedUntil: number }>();

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as { email?: string; password?: string } | null;
  const email = body?.email?.trim().toLowerCase();
  const password = body?.password || "";
  if (!email || !password) return NextResponse.json({ error: "Enter your email and password." }, { status: 400 });

  const record = attempts.get(email);
  if (record && record.lockedUntil > Date.now()) {
    const minutes = Math.ceil((record.lockedUntil - Date.now()) / 60_000);
    return NextResponse.json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` }, { status: 429 });
  }

  const user = authenticate(email, password);
  if (!user) {
    const count = (record?.count || 0) + 1;
    attempts.set(email, { count, lockedUntil: count >= MAX_ATTEMPTS ? Date.now() + LOCKOUT_MS : 0 });
    return NextResponse.json({ error: "Incorrect email or password." }, { status: 401 });
  }
  attempts.delete(email);

  const response = NextResponse.json({ ok: true });
  response.cookies.set(APP_COOKIE, signValue({ email: user.email, issuedAt: Date.now() }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" });
  return response;
}
