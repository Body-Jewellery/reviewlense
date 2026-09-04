import { formatDate } from "./time";

export { formatDate };

export const BRANCH_TONES: Record<string, string> = {
  "Oxford Street": "coral",
  Liverpool: "blue",
  Bluewater: "green",
  Trafford: "gold",
  Edinburgh: "coral",
};

export const BUSINESS_NAME = process.env.BUSINESS_NAME || "Tish Lyon";

export function branchName(title: string) {
  const lower = title.toLowerCase();
  for (const branch of Object.keys(BRANCH_TONES)) {
    if (lower.includes(branch.toLowerCase())) return branch;
  }
  return title;
}

export function toneFor(branch: string) {
  return BRANCH_TONES[branch] || "coral";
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
  const raw = process.env.PLACE_IDS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    // Trimmed, and blanks dropped. Untrimmed ids reached the actor input, so a
    // stray space made a run that bills per returned review ask Google for a
    // place that cannot exist.
    return Object.entries(parsed)
      .map(([branch, placeId]) => [branch.trim(), String(placeId).trim()] as [string, string])
      .filter(([branch, placeId]) => branch && placeId);
  } catch {
    return [];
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
