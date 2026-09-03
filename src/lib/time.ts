/**
 * Every user of this dashboard is in the UK, so all dates are interpreted and
 * displayed in Europe/London regardless of where the code runs.
 *
 * This matters because review timestamps are stored as UTC ISO strings but
 * formatted in two places - during sync on the server (Railway runs UTC) and in
 * the browser. Without an explicit zone those two disagree: a review posted at
 * 23:30 UTC on 30 June is 00:30 BST on 1 July, so the same review showed a
 * different date depending on which side rendered it.
 */
export const TIME_ZONE = "Europe/London";

const DAY_MS = 86400000;

/**
 * How far ahead of UTC the zone is at a given instant, in ms. Derived from Intl
 * rather than hardcoded BST/GMT rules, so it stays correct across DST changes.
 */
export function zoneOffsetMs(instant: number, timeZone = TIME_ZONE) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  // Read the local wall clock back as if it were UTC; the difference is the offset.
  const asIfUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return asIfUtc - instant;
}

/**
 * The UTC instant of 00:00 on a yyyy-mm-dd date, as that date is lived in the UK.
 * NaN for an unparseable date.
 *
 * Two passes: the first offset is looked up at the wrong instant when the guess
 * lands on the far side of a DST change, and the second corrects it. UK clocks
 * change at 01:00 local, so local midnight always exists and is unambiguous.
 */
export function zonedDayStart(date: string): number {
  const naive = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(naive)) return NaN;
  let instant = naive - zoneOffsetMs(naive);
  instant = naive - zoneOffsetMs(instant);
  return instant;
}

/** The next yyyy-mm-dd calendar date. Used only as a label, so UTC math is safe. */
function nextDay(date: string): string {
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed)) return date;
  return new Date(parsed + DAY_MS).toISOString().slice(0, 10);
}

/**
 * The last millisecond of that UK day.
 *
 * Derived from the start of the following day, not start + 24h: the two DST
 * transition days are 23 and 25 hours long here, so a fixed 24-hour span either
 * spilled into the next day (29 March) or cut the final hour off (25 October).
 */
export function zonedDayEnd(date: string): number {
  const start = zonedDayStart(date);
  if (Number.isNaN(start)) return NaN;
  const nextStart = zonedDayStart(nextDay(date));
  return (Number.isNaN(nextStart) ? start + DAY_MS : nextStart) - 1;
}

/** "24 Aug 2026", always in UK time. */
export function formatDate(iso?: string) {
  if (!iso) return "Recently";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Recently";
  return parsed.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: TIME_ZONE });
}

/** "24 Aug, 14:05", always in UK time. */
export function formatDateTime(iso?: string) {
  if (!iso) return "Never";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Never";
  return parsed.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TIME_ZONE });
}

/** "1 Jun 2026" from a yyyy-mm-dd input value, read as a UK date. */
export function formatDayInput(date: string) {
  const start = zonedDayStart(date);
  if (Number.isNaN(start)) return date;
  return new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: TIME_ZONE });
}

/**
 * Today's calendar day in UK time as YYYY-MM-DD.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC day, which is a different
 * day from just after midnight until 01:00 during BST - long enough for the
 * calendar's "today" pill and Today button to both select yesterday, and for a
 * CSV to be stamped with the wrong date.
 */
export function dayKeyFor(now: Date) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(now)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Calendar month key (YYYY-MM) in UK time, for the monthly spend ledger. */
export function monthKeyFor(now: Date) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit" });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(now)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}`;
}
