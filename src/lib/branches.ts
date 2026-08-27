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

/** Branch name -> Google Maps URL, from BRANCH_MAPS_URLS as JSON. */
export function branchMapsUrls(): Array<[string, string]> {
  const raw = process.env.BRANCH_MAPS_URLS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    return Object.entries(parsed).filter(([branch, url]) => branch && url);
  } catch {
    return [];
  }
}
