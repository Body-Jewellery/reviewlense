import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readSettings, writeSettings } from "@/lib/settings";

/**
 * The staff reward shortlist.
 *
 * Any signed-in user, not just an admin: spotting a review worth rewarding is
 * the job of whoever is reading reviews. It is shared workspace state, which is
 * the whole point - it used to live in localStorage, so each manager kept a
 * private shortlist nobody else could see and the CSV's reward column differed
 * depending on who exported it.
 */
export async function POST(request: Request) {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });

  const body = await request.json().catch(() => null) as { key?: string; on?: boolean } | null;
  const key = (body?.key || "").trim();
  if (!key) return NextResponse.json({ error: "A review and artist are required." }, { status: 400 });

  const settings = readSettings();
  const has = settings.rewardShortlist.includes(key);
  const on = typeof body?.on === "boolean" ? body.on : !has;
  settings.rewardShortlist = on
    ? [...new Set([...settings.rewardShortlist, key])]
    : settings.rewardShortlist.filter((entry) => entry !== key);

  writeSettings(settings);
  return NextResponse.json({ rewardShortlist: settings.rewardShortlist });
}
