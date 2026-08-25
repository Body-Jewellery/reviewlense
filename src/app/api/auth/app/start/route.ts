import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "node:crypto";
import { APP_STATE_COOKIE, appAuthUrl } from "@/lib/app-auth";

export async function GET(request: Request) {
  const origin = new URL(request.url).origin;
  const state = crypto.randomBytes(16).toString("hex");
  const response = NextResponse.redirect(appAuthUrl(origin, state));
  (await cookies()).set(APP_STATE_COOKIE, state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 600, path: "/" });
  return response;
}
