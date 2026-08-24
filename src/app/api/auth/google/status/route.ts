import { NextResponse } from "next/server";
import { googleSession } from "@/lib/google-auth";

export async function GET() {
  const session = await googleSession();
  return NextResponse.json({ connected: Boolean(session) });
}
