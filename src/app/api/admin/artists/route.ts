import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { DEFAULT_ROSTER, aliasSuggestions, ambiguousNames, confirmedDistinct, discoverArtists, duplicateSuggestions, mergeSeed, pairKey, readRoster, studioBreakdown, unevidencedTerms, writeRoster } from "@/lib/artists";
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

/**
 * Drops every settled pair that mentions this name.
 *
 * Called when a name is removed, blocked or merged away: the pair it belonged to
 * is no longer a live question, and a stale entry would silently reapply the old
 * verdict if that name ever came back.
 */
function forgetPairsFor(pairs: string[], name: string) {
  const lower = name.trim().toLowerCase();
  return pairs.filter((key) => !key.split("|").includes(lower));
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
    // Pairs already settled as two people. Listed so the choice can be undone -
    // a permanent decision with no way back is a trap, however well meant.
    distinct: confirmedDistinct(roster),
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
    /**
     * Roster names that are also ordinary English words, with the counts needed
     * to judge them. Matching is case-insensitive by default now - a customer
     * writing "thank you boo" is naming Boo - so this is a hint, not a rule.
     */
    ambiguous: ambiguousNames(roster, reviews),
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

  const body = await request.json().catch(() => null) as { action?: string; name?: string; alias?: string; into?: string; studios?: string[]; on?: boolean; shopifyNames?: string[] } | null;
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
      roster.distinctPairs = forgetPairsFor(roster.distinctPairs, name);
    } else if (action === "block") {
      // Rejecting a suggestion has to be remembered, or discovery proposes it again
      // on every load.
      roster.artists = roster.artists.filter((a) => a.name.toLowerCase() !== name.toLowerCase());
      roster.distinctPairs = forgetPairsFor(roster.distinctPairs, name);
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
      // Merging is the opposite verdict to "different people", so any settled
      // pair mentioning the name that just became an alias is now wrong. Left
      // in place it would contradict the roster, and would come back to life if
      // the name were ever split out again.
      roster.distinctPairs = forgetPairsFor(roster.distinctPairs, name);
    } else if (action === "scope") {
      // Empty list means every studio. Restricting is always opt-in.
      const target = find(name);
      if (!target) throw new Error(`${name} is not on the roster.`);
      const studios = Array.isArray(body?.studios) ? body.studios.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [];
      target.studios = [...new Set(studios)];
    } else if (action === "capital") {
      // Require a capital in the review before this name counts. Off by
      // default: the old blanket rule cost Boo 2 of her 20 mentions. On is for
      // the one name that needs it - "will" occurs 59 times as an ordinary word
      // in these reviews, so a hired Will would otherwise collect 70 reviews
      // instead of 18.
      const target = find(name);
      if (!target) throw new Error(`${name} is not on the roster.`);
      if (body?.on === true) target.requireCapital = true;
      else delete target.requireCapital;
    } else if (action === "distinct") {
      // "They are two different people." The third answer the panel was missing:
      // it offered only "merge into A" or "merge into B", so a pair that is
      // genuinely two people had no resolution and came back on every load.
      const other = body?.into?.trim();
      if (!other) throw new Error("Name the other artist in the pair.");
      if (other.toLowerCase() === name.toLowerCase()) throw new Error("That is one name, not a pair.");
      // Both must actually be on the roster. Marking a pair distinct when one
      // side does not exist would store a decision that can never be shown or
      // undone, and would silently resurrect if that name were added later.
      if (!find(name)) throw new Error(`${name} is not on the roster.`);
      if (!find(other)) throw new Error(`${other} is not on the roster.`);
      const key = pairKey(name, other);
      if (!roster.distinctPairs.includes(key)) roster.distinctPairs.push(key);
    } else if (action === "undistinct") {
      // Undo. The pair returns to the suggestions list.
      const other = body?.into?.trim();
      if (!other) throw new Error("Name the other artist in the pair.");
      const key = pairKey(name, other);
      roster.distinctPairs = roster.distinctPairs.filter((entry) => entry !== key);
    } else if (action === "unalias") {
      for (const artist of roster.artists) {
        artist.aliases = artist.aliases.filter((x) => x.toLowerCase() !== name.toLowerCase());
      }
    } else if (action === "shopify") {
      // How Shopify spells this artist on POS orders, for the payroll
      // calculation. A Shopify name belongs to one artist only - two would pay
      // the same reviews twice - so assigning it here moves it off anyone else.
      const { normaliseName } = await import("@/lib/bonus");
      const target = find(name);
      if (!target) throw new Error(`${name} is not on the roster.`);
      const wanted = [...new Set((Array.isArray(body?.shopifyNames) ? body.shopifyNames : []).filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()))];
      for (const artist of roster.artists) {
        if (artist === target) continue;
        const kept = (artist.shopifyNames ?? []).filter((existing) => !wanted.some((next) => normaliseName(next) === normaliseName(existing)));
        if (kept.length) artist.shopifyNames = kept; else delete artist.shopifyNames;
      }
      if (wanted.length) target.shopifyNames = wanted; else delete target.shopifyNames;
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
