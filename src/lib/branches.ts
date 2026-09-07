import { formatDate } from "./time";
import { readSettings } from "./settings";

export { formatDate };

export const BRANCH_TONES: Record<string, string> = {
  "Oxford Street": "coral",
  Liverpool: "blue",
  Bluewater: "green",
  Trafford: "gold",
  Edinburgh: "coral",
};

export const BUSINESS_NAME = process.env.BUSINESS_NAME || "Tish Lyon";

/**
 * Every branch this workspace knows, seed plus whatever the owner added.
 *
 * Server-only, like the rest of this module - nothing under a "use client"
 * directive imports it, checked before readSettings was introduced here,
 * because settings.ts reads the volume with node:fs and would otherwise be
 * dragged into the browser bundle.
 */
function ownerTones(): Record<string, string> {
  try {
    return readSettings().tones;
  } catch {
    // A settings read must never be what stops a sync attributing a review.
    return {};
  }
}

/**
 * Normalises whatever Google calls a place to the branch name in use.
 *
 * Longest name first, not insertion order. The old version scanned
 * Object.keys(BRANCH_TONES) and returned the first substring hit, which was
 * safe only because those five keys happen not to be prefixes of one another.
 * Once the owner can add names, "Oxford" ordered before "Oxford Street" would
 * shadow it - the same class artists.ts:461 already sorts around.
 */
export function branchName(title: string) {
  const lower = title.toLowerCase();
  const known = [...new Set([...Object.keys(BRANCH_TONES), ...Object.keys(ownerTones())])]
    .sort((a, b) => b.length - a.length);
  for (const branch of known) {
    if (lower.includes(branch.toLowerCase())) return branch;
  }
  return title;
}

export function toneFor(branch: string) {
  return BRANCH_TONES[branch] || ownerTones()[branch] || "coral";
}

export function initialsFor(name: string) {
  return name.split(/\s+/).filter(Boolean).map((word) => word[0]).join("").slice(0, 2).toUpperCase() || "GB";
}


/**
 * Branch name -> Google place id, from PLACE_IDS as JSON. Place ids are the
 * canonical identifier: both the Places fallback and the Apify actor take them
 * directly, so no Maps URL resolution is needed anywhere.
 */
export function branchPlaceIds(): Array<[string, string]> {
  // The owner's studios override the env seed on a name collision, because the
  // owner edited theirs more recently than the deploy set the variable.
  let owned: Record<string, string> = {};
  try {
    owned = readSettings().placeIds;
  } catch {
    owned = {};
  }
  const raw = process.env.PLACE_IDS;
  if (!raw && !Object.keys(owned).length) return [];
  try {
    const parsed = { ...(raw ? JSON.parse(raw) as Record<string, string> : {}), ...owned };
    // Trimmed, and blanks dropped. Untrimmed ids reached the actor input, so a
    // stray space made a run that bills per returned review ask Google for a
    // place that cannot exist.
    return Object.entries(parsed)
      .map(([branch, placeId]) => [branch.trim(), String(placeId).trim()] as [string, string])
      .filter(([branch, placeId]) => branch && placeId);
  } catch {
    // Malformed PLACE_IDS must not take the owner's studios down with it.
    return Object.entries(owned)
      .map(([branch, placeId]) => [branch.trim(), String(placeId).trim()] as [string, string])
      .filter(([branch, placeId]) => branch && placeId);
  }
}

/** Returns the first place id claimed by more than one branch, or null. */
export function duplicatePlaceId(branches: Array<[string, string]>) {
  const seen = new Set<string>();
  for (const [, placeId] of branches) {
    const normalized = placeId.trim();
    if (seen.has(normalized)) return placeId;
    seen.add(normalized);
  }
  return null;
}
