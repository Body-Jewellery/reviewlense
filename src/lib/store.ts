import fs from "node:fs";
import path from "node:path";

export type StoredReview = {
  id: string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  dateISO?: string;
  rating: number;
  text: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
  googleMapsUrl?: string;
  /** Direct link to this specific review on Google Maps, when the source provides one. */
  reviewUrl?: string;
  /** Canonical artist names matched against the roster. Derived on read. */
  artists?: string[];
  /**
   * The studio's own public reply on Google, when there is one.
   *
   * Stored rather than derived: it is the reviewer-facing record of what was
   * already said, and it is the only sample of the house voice there is - the
   * reply suggestions are written to match these.
   *
   * Absent on every review fetched before this field existed, which reads the
   * same as "not replied to". Only a refetch can tell those two apart.
   */
  replyText?: string;
  replyDate?: string;
};

export type StoredLocation = { name: string; count: number; tone: string; business?: string; url?: string; averageRating?: number };

export type ReviewSource = "demo" | "places" | "apify" | "business-profile";

export type WorkspaceData = {
  reviews: StoredReview[];
  locations: StoredLocation[];
  syncedAt: string | null;
  source?: ReviewSource;
  /** Locations that failed this sync, so a partial pull is visible rather than silent. */
  errors?: string[];
};

/** Higher wins. A sync may never replace stored data with a weaker source. */
const SOURCE_RANK: Record<string, number> = { demo: 0, places: 1, apify: 2, "business-profile": 3 };

export function sourceRank(source?: string | null) {
  return SOURCE_RANK[source || ""] ?? 0;
}

/**
 * True when `incoming` may overwrite `existing`. Blocks the failure mode where an
 * expired Google session drops sync to Places/demo and five fake reviews replace
 * a full Business Profile pull.
 */
export function canReplace(incoming: ReviewSource, existing?: string | null, existingCount = 0) {
  if (!existing || existingCount === 0) return true;
  return sourceRank(incoming) >= sourceRank(existing);
}

/** Dedupe by review id, newest first. Incoming wins on conflict. */
export function mergeReviews(existing: StoredReview[], incoming: StoredReview[]): StoredReview[] {
  const byId = new Map(existing.map((review) => [review.id, review]));
  for (const review of incoming) byId.set(review.id, review);
  return [...byId.values()].sort((a, b) => (b.dateISO || "").localeCompare(a.dateISO || ""));
}

const dataDir = () => process.env.DATA_DIR || ".data";
const file = () => path.join(dataDir(), "workspace.json");

/** Write via temp file + rename so a crash mid-write cannot truncate the target. */
export function writeJson(target: string, data: unknown) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, target);
}

export function readWorkspace(): WorkspaceData {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), "utf8")) as WorkspaceData;
    // {} or null parse fine and then stored.reviews.length throws downstream.
    if (!parsed || !Array.isArray(parsed.reviews) || !Array.isArray(parsed.locations)) {
      return { reviews: [], locations: [], syncedAt: null };
    }
    return parsed;
  } catch {
    return { reviews: [], locations: [], syncedAt: null };
  }
}

export function writeWorkspace(data: WorkspaceData) {
  writeJson(file(), data);
}
