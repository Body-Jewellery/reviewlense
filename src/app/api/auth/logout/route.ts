import { NextResponse } from "next/server";
import { APP_COOKIE } from "@/lib/app-auth";

export async function POST() {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(APP_COOKIE);
  return response;
}
