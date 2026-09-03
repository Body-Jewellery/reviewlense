import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { googleSession } from "@/lib/google-auth";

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
  // The one route in the app with no guard at all. It reflects only the
  // caller's own cookie, so the impact was low, but default-deny has to mean
  // every route: a session, not the admin role, because the dashboard polls
  // this for every signed-in member and a 403 would be a console error each
  // time they load it.
  if (!(await appUser())) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const session = await googleSession();
  return NextResponse.json({ connected: Boolean(session) });
}
