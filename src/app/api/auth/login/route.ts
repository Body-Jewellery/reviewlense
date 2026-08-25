import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { APP_COOKIE, authenticate, signValue } from "@/lib/app-auth";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as { email?: string; password?: string } | null;
  const email = body?.email?.trim().toLowerCase();
  const password = body?.password || "";
  if (!email || !password) return NextResponse.json({ error: "Enter your email and password." }, { status: 400 });

  const user = authenticate(email, password);
  if (!user) return NextResponse.json({ error: "Incorrect email or password." }, { status: 401 });

  const response = NextResponse.json({ ok: true });
  response.cookies.set(APP_COOKIE, signValue({ email: user.email, issuedAt: Date.now() }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 60 * 60 * 24 * 30, path: "/" });
  void cookies;
  return response;
}
