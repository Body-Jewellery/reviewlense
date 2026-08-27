import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./store";
import { monthKeyFor } from "./time";

/**
 * Apify bills per review returned, so cost is controlled by asking for fewer
 * reviews - not by discarding them after the fact. This tracks what has been
 * fetched so a runaway loop or a mis-set date window cannot quietly spend.
 */
export type UsageLedger = {
  /** Calendar month the counters belong to, YYYY-MM. Counters reset on rollover. */
  month: string;
  reviewsFetched: number;
  runs: number;
  /** Last attempt, successful or not. Drives the minimum-interval gate. */
  lastRunAt: string | null;
  /** Last run that actually returned data. Drives the reviewsStartDate window. */
  lastSuccessAt: string | null;
  /** Rolling record of recent runs, newest first, for velocity analysis. */
  history: Array<{ at: string; reviews: number; newReviews: number }>;
};

export const COST_PER_1K = Number(process.env.APIFY_COST_PER_1K) || 0.4;
const HISTORY_LIMIT = 30;

const file = () => path.join(process.env.DATA_DIR || ".data", "sync-usage.json");

/** UK calendar month, so the spend period matches the business's own month. */
export function monthKey(now: Date) {
  return monthKeyFor(now);
}

export function emptyLedger(now: Date): UsageLedger {
  return { month: monthKey(now), reviewsFetched: 0, runs: 0, lastRunAt: null, lastSuccessAt: null, history: [] };
}

export function readLedger(now = new Date()): UsageLedger {
  let ledger: UsageLedger;
  try {
    ledger = JSON.parse(fs.readFileSync(file(), "utf8")) as UsageLedger;
  } catch {
    return emptyLedger(now);
  }
  // A file holding null, or one truncated to a partial object, parses fine and
  // then poisons the counters (undefined + n = NaN, and NaN >= budget is false
  // forever - the budget gate would never fire again).
  if (!ledger || typeof ledger !== "object" || typeof ledger.month !== "string" || typeof ledger.reviewsFetched !== "number" || Number.isNaN(ledger.reviewsFetched)) {
    return emptyLedger(now);
  }
  if (typeof ledger.runs !== "number" || Number.isNaN(ledger.runs)) ledger.runs = 0;
  if (ledger.month !== monthKey(now)) {
    // New month: zero the spend counters but keep the timestamps, or the next
    // run would refetch the whole history from a null start date.
    return { ...emptyLedger(now), lastRunAt: ledger.lastRunAt, lastSuccessAt: ledger.lastSuccessAt, history: ledger.history || [] };
  }
  return { ...ledger, history: ledger.history || [] };
}

export function writeLedger(ledger: UsageLedger) {
  writeJson(file(), ledger);
}

export function estimatedCost(reviews: number) {
  return Math.round((reviews / 1000) * COST_PER_1K * 10000) / 10000;
}

export type Gate =
  | { allowed: true; ledger: UsageLedger }
  | { allowed: false; status: number; reason: string; ledger: UsageLedger };

/**
 * Decides whether a paid sync may run. Server side on purpose: it then applies
 * to the scheduled job, a manual dashboard click and a stray curl alike, rather
 * than living in one caller that can be bypassed.
 */
export function checkGate(options: { force?: boolean; now?: Date } = {}): Gate {
  const now = options.now || new Date();
  const ledger = readLedger(now);

  if (process.env.SYNC_PAUSED === "1") {
    return { allowed: false, status: 423, reason: "Sync is paused (SYNC_PAUSED=1). Unset it to resume.", ledger };
  }

  const budget = Number(process.env.APIFY_MONTHLY_REVIEW_BUDGET) || 20000;
  if (ledger.reviewsFetched >= budget) {
    return {
      allowed: false,
      status: 429,
      reason: `Monthly budget reached: ${ledger.reviewsFetched}/${budget} reviews this month (about $${estimatedCost(ledger.reviewsFetched)}). Raise APIFY_MONTHLY_REVIEW_BUDGET or wait for ${ledger.month} to roll over.`,
      ledger,
    };
  }

  // force covers the deliberate backfill and a manual "sync now" click.
  if (!options.force && ledger.lastRunAt) {
    // Number(x) || default, not ??: a blanked variable in the Railway UI gives
    // Number("") === 0, which would silently disable the gate.
    const minHours = Number(process.env.SYNC_MIN_INTERVAL_HOURS) || 168;
    const elapsedHours = (now.getTime() - Date.parse(ledger.lastRunAt)) / 3600000;
    if (Number.isFinite(elapsedHours) && elapsedHours < minHours) {
      const wait = Math.ceil(minHours - elapsedHours);
      return {
        allowed: false,
        status: 425,
        reason: `Last sync was ${Math.floor(elapsedHours)}h ago and SYNC_MIN_INTERVAL_HOURS is ${minHours}. Next run in about ${wait}h.`,
        ledger,
      };
    }
  }

  return { allowed: true, ledger };
}

/**
 * Start date for the actor's reviewsStartDate. Overlaps the previous window so a
 * review posted during the last run, or one Google indexes late, is not missed.
 * Null means no lower bound, i.e. a full backfill.
 */
export function reviewsStartDate(ledger: UsageLedger, now = new Date()): string | null {
  if (!ledger.lastSuccessAt) return null;
  const overlapHours = Number(process.env.SYNC_OVERLAP_HOURS) || 48;
  const from = Date.parse(ledger.lastSuccessAt) - overlapHours * 3600000;
  if (!Number.isFinite(from)) return null;
  return new Date(Math.min(from, now.getTime())).toISOString().slice(0, 10);
}

export function recordRun(ledger: UsageLedger, fetched: number, newReviews: number, now = new Date()): UsageLedger {
  const at = now.toISOString();
  return {
    ...ledger,
    reviewsFetched: ledger.reviewsFetched + fetched,
    runs: ledger.runs + 1,
    lastRunAt: at,
    lastSuccessAt: fetched > 0 ? at : ledger.lastSuccessAt,
    history: [{ at, reviews: fetched, newReviews }, ...ledger.history].slice(0, HISTORY_LIMIT),
  };
}
