import { NextResponse } from "next/server";
import { ADMIN_EMAIL, ADMIN_EMAILS, addUser, appUser, listUsers, removeUser, setPassword } from "@/lib/app-auth";

export async function GET() {
  const user = await appUser();
  // The account roster is the target list for a brute-force attempt; members do not need it.
  if (user?.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  return NextResponse.json({ admin: ADMIN_EMAIL, admins: ADMIN_EMAILS, users: listUsers() });
}

export async function POST(request: Request) {
  const user = await appUser();
  if (user?.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  const body = await request.json().catch(() => null) as { email?: string; password?: string; action?: string } | null;
  const email = body?.email?.trim().toLowerCase();
  if (!body || !email) return NextResponse.json({ error: "Enter an email and password." }, { status: 400 });
  try {
    if (body.action === "remove") {
      removeUser(email);
      return NextResponse.json({ users: listUsers() });
    }
    if (body.action === "reset") {
      setPassword(email, body.password || "");
      return NextResponse.json({ users: listUsers() });
    }
    addUser(email, body.password || "");
    return NextResponse.json({ users: listUsers() });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not update user." }, { status: 400 });
  }
}
