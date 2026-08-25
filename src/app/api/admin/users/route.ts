import { NextResponse } from "next/server";
import { ADMIN_EMAIL, appUser, listMembers, removeMember, saveMember } from "@/lib/app-auth";

export async function GET() {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  return NextResponse.json({ admin: ADMIN_EMAIL.toLowerCase(), members: listMembers() });
}

export async function POST(request: Request) {
  const user = await appUser();
  if (user?.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  const body = await request.json().catch(() => null) as { email?: string; action?: string } | null;
  const email = body?.email?.trim().toLowerCase();
  if (!body || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  if (body.action === "remove") {
    removeMember(email);
    return NextResponse.json({ members: listMembers(), removed: email });
  }
  saveMember(email);
  return NextResponse.json({ members: listMembers(), added: email });
}
