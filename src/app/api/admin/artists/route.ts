import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { DEFAULT_ROSTER, aliasSuggestions, discoverArtists, duplicateSuggestions, mergeSeed, readRoster, studioBreakdown, unevidencedTerms, writeRoster } from "@/lib/artists";
import type { Roster } from "@/lib/artists";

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

/**
 * The roster is what decides who counts as an artist, so it is admin-only: a
 * member editing it would silently rewrite every KPI in the dashboard.
 */
async function requireAdmin() {
  const user = await appUser();
  return user?.role === "admin" ? null : NextResponse.json({ error: "Admin access required." }, { status: 403 });
}

function payload(roster: Roster, minCount = 2) {
  const reviews = readWorkspace().reviews.map((review) => ({ text: review.text, studio: review.studio, author: review.author, date: review.date }));
  // Two mentions is the default because one-off mis-parses are common, but a real
  // artist can sit below it - Inka has exactly one mention. minCount=1 makes those
  // reachable, so no genuine name is invisible the way Paige was.
  const suggestions = discoverArtists(reviews, roster, minCount);
  return {
    roster,
    // Names the grammar proposes that nobody has confirmed or rejected yet.
    suggestions,
    // Of those, the ones that look like a variant of an existing artist - offered
    // as a merge, because a new entry would split that person's leaderboard row.
    aliasCandidates: aliasSuggestions(suggestions, roster),
    // Existing entries similar enough to be one person. Confirmation only:
    // Holly and Molly score alike and are different people.
    duplicates: duplicateSuggestions(roster),
    minCount,
    // Where each artist's name actually shows up, so scoping is a decision made
    // against evidence rather than a rule applied blindly.
    studioUsage: studioBreakdown(reviews, roster),
    /**
     * Roster terms that occur in ZERO stored reviews, so they cannot ever match
     * anything. Surfaced rather than deleted, because "absent from 465 reviews"
     * is strong evidence a spelling was invented but is not proof it will never
     * be used - a new review could spell a real nickname that way tomorrow.
     *
     * This list exists because four aliases in the original seed - Izzie, Izzi,
     * Issy and Hanna - were invented outright, and a live roster saved before
     * they were removed is still carrying them.
     */
    unevidencedTerms: unevidencedTerms(roster, reviews),
    knownStudios: [...new Set(readWorkspace().locations.map((l) => l.name))],
  };
}

export async function GET(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const min = Number(new URL(request.url).searchParams.get("min"));
  return NextResponse.json(payload(readRoster(), min === 1 ? 1 : 2));
}

export async function POST(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const body = await request.json().catch(() => null) as { action?: string; name?: string; alias?: string; into?: string; studios?: string[] } | null;
  const action = body?.action;
  const name = body?.name?.trim();

  /**
   * The two seed-application actions, which are the only ones that do not take a
   * name, so they are handled before the name check below.
   *
   * They exist because of a gap that made every seed improvement invisible to a
   * live install. `readRoster` consults DEFAULT_ROSTER only when artists.json is
   * absent, so once the volume has a roster - which it has had for weeks - a
   * regenerated seed reaches nobody. The owner was still being offered
   * "Rhianna", "Federila" and "Rok" as new names when all three are already
   * evidenced aliases in the current seed. Shipping the seed is a code change;
   * applying it is a data change, and only the owner can authorise that.
   */
  if (action === "merge-seed" || action === "reseed") {
    const before = readRoster();
    if (action === "reseed") {
      // Destructive: everything the owner curated is discarded. Offered because
      // a roster built from a broken extractor can be worse than starting over.
      writeRoster(structuredClone(DEFAULT_ROSTER));
      const after = readRoster();
      return NextResponse.json({
        ...payload(after),
        applied: {
          mode: "reseed",
          artistsBefore: before.artists.length,
          artistsAfter: after.artists.length,
          discardedArtists: before.artists.filter((a) => !DEFAULT_ROSTER.artists.some((d) => d.name.toLowerCase() === a.name.toLowerCase())).map((a) => a.name),
          discardedBlocked: before.blocked,
        },
      });
    }

    // Additive, and the one to recommend. The rules live in mergeSeed so the
    // self-check exercises the same code this route runs.
    const merged = mergeSeed(before);
    writeRoster(merged.roster);
    return NextResponse.json({
      ...payload(readRoster()),
      applied: { mode: "merge-seed", ...merged, roster: undefined },
    });
  }

  if (!action || !name) return NextResponse.json({ error: "An action and a name are required." }, { status: 400 });

  const roster = readRoster();
  const find = (value: string) => roster.artists.find((a) => a.name.toLowerCase() === value.toLowerCase());
  const known = (value: string) =>
    roster.artists.some((a) => a.name.toLowerCase() === value.toLowerCase() || a.aliases.some((x) => x.toLowerCase() === value.toLowerCase()));

  try {
    if (action === "add") {
      if (name.length < 2) throw new Error("A name needs at least two characters.");
      if (known(name)) throw new Error(`${name} is already on the roster.`);
      roster.artists.push({ name, aliases: [], studios: [] });
      roster.blocked = roster.blocked.filter((b) => b.toLowerCase() !== name.toLowerCase());
    } else if (action === "remove") {
      roster.artists = roster.artists.filter((a) => a.name.toLowerCase() !== name.toLowerCase());
    } else if (action === "block") {
      // Rejecting a suggestion has to be remembered, or discovery proposes it again
      // on every load.
      roster.artists = roster.artists.filter((a) => a.name.toLowerCase() !== name.toLowerCase());
      if (!roster.blocked.some((b) => b.toLowerCase() === name.toLowerCase())) roster.blocked.push(name);
    } else if (action === "unblock") {
      roster.blocked = roster.blocked.filter((b) => b.toLowerCase() !== name.toLowerCase());
    } else if (action === "alias") {
      // Attach `name` to `into` as the same person, folding any entry `name` had.
      const into = body?.into?.trim();
      if (!into) throw new Error("Choose which artist this name belongs to.");
      const target = find(into);
      if (!target) throw new Error(`${into} is not on the roster.`);
      if (target.name.toLowerCase() === name.toLowerCase()) throw new Error("An artist cannot be their own alias.");
      const existing = find(name);
      if (existing) {
        for (const alias of existing.aliases) {
          if (!target.aliases.some((x) => x.toLowerCase() === alias.toLowerCase())) target.aliases.push(alias);
        }
        roster.artists = roster.artists.filter((a) => a.name.toLowerCase() !== name.toLowerCase());
      }
      if (!target.aliases.some((x) => x.toLowerCase() === name.toLowerCase())) target.aliases.push(name);
    } else if (action === "scope") {
      // Empty list means every studio. Restricting is always opt-in.
      const target = find(name);
      if (!target) throw new Error(`${name} is not on the roster.`);
      const studios = Array.isArray(body?.studios) ? body.studios.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [];
      target.studios = [...new Set(studios)];
    } else if (action === "unalias") {
      for (const artist of roster.artists) {
        artist.aliases = artist.aliases.filter((x) => x.toLowerCase() !== name.toLowerCase());
      }
    } else {
      return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not update the roster." }, { status: 400 });
  }

  writeRoster(roster);
  const min = Number(new URL(request.url).searchParams.get("min"));
  return NextResponse.json(payload(readRoster(), min === 1 ? 1 : 2));
}
