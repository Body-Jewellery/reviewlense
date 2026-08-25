import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";

export async function GET() {
  const user = await appUser();
  return NextResponse.json({ email: user?.email || null, role: user?.role || null });
}
