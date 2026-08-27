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

export function formatDate(iso?: string) {
  if (!iso) return "Recently";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Recently";
  return parsed.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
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
    return Object.entries(parsed).filter(([branch, placeId]) => branch && placeId);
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
