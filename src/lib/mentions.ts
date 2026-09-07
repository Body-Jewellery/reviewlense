import { zonedDayEnd, zonedDayStart } from "./time";

/**
 * The "Most mentioned artists" ranking.
 *
 * One function, two consumers: the dashboard panel and GET /api/mentions,
 * which feeds the payroll bonus tool (APR). It used to live inside the panel's
 * useMemo; moving it here means a bonus can never be paid on a number the
 * panel would not show.
 */

/** The fields the ranking reads. The client Review and StoredReview both satisfy it. */
export type MentionSource = {
  id: string | number;
  studio: string;
  dateISO?: string;
  rating?: number;
  artists?: string[];
};

/** Inclusive millisecond range. */
export type MentionRange = { from: number; to: number };

export const OPEN_END = Number.MAX_SAFE_INTEGER;

export type ArtistRank = {
  artist: string;
  /** Reviews naming the artist. One review counts once however often it names them. */
  count: number;
  /** Descending star order; levels with no reviews are omitted rather than shown as zeroes. */
  stars: { stars: number; count: number }[];
};

export type ArtistRanking = { rows: ArtistRank[]; artists: number; mentions: number };

/** Undated reviews are never hidden by a window; a missing date is not evidence. */
export function inWindow(dateISO: string | undefined, range: MentionRange) {
  if (!dateISO) return true;
  const time = Date.parse(dateISO);
  return Number.isNaN(time) || (time >= range.from && time <= range.to);
}

/**
 * Inclusive London calendar-day range from yyyy-mm-dd labels; either end may be
 * empty for an open range. "30 June" means that day as lived in the UK, through
 * 23:59:59, not the UTC day of the same name. Swapped ends are normalised before
 * resolving, so the inclusive end-of-day lands on the later date.
 */
export function dayRange(from: string, to: string): MentionRange {
  if (from && to && from > to) [from, to] = [to, from];
  const start = from ? zonedDayStart(from) : NaN;
  const end = to ? zonedDayEnd(to) : NaN;
  return { from: Number.isNaN(start) ? 0 : start, to: Number.isNaN(end) ? OPEN_END : end };
}

/**
 * Distinct reviews per artist, not raw mentions: one review is one customer
 * event however many times it names the artist. `studio` scopes to one branch;
 * the default counts every branch.
 */
export function rankArtists(reviews: MentionSource[], range: MentionRange, studio = "All studios"): ArtistRanking {
  const byArtist = new Map<string, { ids: Set<string>; stars: Map<number, number> }>();
  for (const review of reviews) {
    if (studio !== "All studios" && review.studio !== studio) continue;
    if (!inWindow(review.dateISO, range)) continue;
    for (const artist of review.artists || []) {
      const entry = byArtist.get(artist) || { ids: new Set<string>(), stars: new Map<number, number>() };
      const id = String(review.id);
      if (!entry.ids.has(id)) {
        entry.ids.add(id);
        if (review.rating) entry.stars.set(review.rating, (entry.stars.get(review.rating) || 0) + 1);
      }
      byArtist.set(artist, entry);
    }
  }
  const rows = [...byArtist.entries()]
    .map(([artist, entry]) => ({
      artist,
      count: entry.ids.size,
      stars: [5, 4, 3, 2, 1]
        .map((stars) => ({ stars, count: entry.stars.get(stars) || 0 }))
        .filter((row) => row.count > 0),
    }))
    .sort((a, b) => b.count - a.count || a.artist.localeCompare(b.artist));
  return { rows, artists: rows.length, mentions: rows.reduce((sum, row) => sum + row.count, 0) };
}

/** Reviews at one star level, 0 when that level is absent. */
export function starsAt(row: ArtistRank, stars: number) {
  return row.stars.find((entry) => entry.stars === stars)?.count ?? 0;
}
