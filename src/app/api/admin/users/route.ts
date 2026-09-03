import { NextResponse } from "next/server";
import { ADMIN_EMAIL, ADMIN_EMAILS, addUser, appUser, listUsers, removeUser, setPassword } from "@/lib/app-auth";

/**
 * Never cached. This reads JSON files on the mounted volume that the owner can
 * change at any moment - the roster, the topic rules, the spend ledger - so a
 * cached GET response would show them a stale dashboard after their own edit.
 *
 * Stated precisely, because a stale response during the audit was first blamed
 * on this: the actual cause was the readers handing out their module-level
 * default for mutation (see the clone() note in settings.ts). This marker is
 * correct on its own merits - a response derived from mutable files must not be
 * cached - but it was not what fixed that bug.
 */
export const dynamic = "force-dynamic";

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
