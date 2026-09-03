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
  /**
   * Rolling record of recent runs, newest first. `costUsd` is Apify's own
   * `usageTotalUsd` for that run where it could be read, and absent otherwise -
   * never an estimate dressed up as a measurement.
   */
  history: Array<{ at: string; reviews: number; newReviews: number; costUsd?: number }>;
};

/**
 * Fallback rate, used only until a real one is known.
 *
 * This was 0.4 - a figure nobody measured. The actor's own listing says "from
 * $0.30 / 1,000 scraped reviews" on a pay-per-event model
 * (apify.com/compass/google-maps-reviews-scraper, read 03 Sep 2026), so every
 * cost the dashboard showed was about a third too high.
 *
 * It is still only an estimate: "from" is a floor, and pay-per-event means the
 * true figure depends on which events a run emits. The authority is
 * `usageTotalUsd` on the run object, which Apify documents as "Total cost in USD
 * for this run. Represents what you actually pay" - recorded per run in
 * `history[].costUsd` and preferred over this constant wherever it exists.
 */
export const COST_PER_1K = Number(process.env.APIFY_COST_PER_1K) || 0.3;
const HISTORY_LIMIT = Number(process.env.SYNC_HISTORY_LIMIT) || 30;

/** One definition, because the enforced cap and the displayed cap had drifted apart before. */
export function monthlyBudget() {
  return Number(process.env.APIFY_MONTHLY_REVIEW_BUDGET) || 20000;
}

/**
 * True when this process looks deployed. NODE_ENV alone is not enough: Next
 * preserves an explicitly-set value, so a host with NODE_ENV=development would
 * skip every production guard.
 */
export function isDeployed() {
  return (
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.VERCEL || process.env.FLY_APP_NAME)
  );
}

/**
 * The ledger holds `lastSuccessAt`, and losing it makes the next sync refetch
 * the entire history and bill for it. Deployed, that file must live on the
 * mounted volume - an unset DATA_DIR writes inside the container, where it
 * disappears on the next redeploy and takes the spend counters with it.
 */
export function dataDirProblem(): string | null {
  if (!isDeployed()) return null;
  const dir = process.env.DATA_DIR;
  if (!dir) return "DATA_DIR is unset, so the spend ledger would be written inside the container and lost on the next redeploy. Set DATA_DIR to the mounted volume path (/data on Railway).";
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    return `DATA_DIR is ${dir} but it is not writable, so the spend ledger cannot be kept. Check the volume is attached.`;
  }
  return null;
}

const file = () => path.join(process.env.DATA_DIR || ".data", "sync-usage.json");

/** A timestamp is usable only if it parses; anything else is treated as absent. */
function usableTime(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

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
  // Unvalidated before. A string here survived into the status route and threw
  // on .filter; recordRun would have spread it into single characters.
  if (!Array.isArray(ledger.history)) ledger.history = [];
  // Both timestamps were unvalidated and each failed OPEN: a corrupt lastRunAt
  // disabled the interval gate, and a corrupt lastSuccessAt produced a null
  // start date, which is the full history and the most expensive run possible.
  // Normalising to null here makes the callers below decide deliberately.
  ledger.lastRunAt = usableTime(ledger.lastRunAt);
  ledger.lastSuccessAt = usableTime(ledger.lastSuccessAt);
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
export function checkGate(options: { force?: boolean; now?: Date; projectedReviews?: number } = {}): Gate {
  const now = options.now || new Date();
  const ledger = readLedger(now);

  if (process.env.SYNC_PAUSED === "1") {
    return { allowed: false, status: 423, reason: "Sync is paused (SYNC_PAUSED=1). Unset it to resume.", ledger };
  }

  // Losing the ledger is the expensive failure, not a cosmetic one: without
  // lastSuccessAt the next run takes the full history and bills for it. Refuse
  // rather than spend against counters that will not survive a redeploy.
  const storage = dataDirProblem();
  if (storage) {
    return { allowed: false, status: 503, reason: `Refusing to sync: ${storage}`, ledger };
  }

  const budget = monthlyBudget();
  if (ledger.reviewsFetched >= budget) {
    return {
      allowed: false,
      status: 429,
      reason: `Monthly budget reached: ${ledger.reviewsFetched}/${budget} reviews this month (about $${estimatedCost(ledger.reviewsFetched)}). Raise APIFY_MONTHLY_REVIEW_BUDGET or wait for ${ledger.month} to roll over.`,
      ledger,
    };
  }

  // The gate used to compare spend-so-far only, so at 19,999 of 20,000 a
  // 25,000-row backfill still passed - a 125% overshoot on a cap that had
  // technically not been reached. A run's own ceiling counts against it.
  const projected = Number(options.projectedReviews) || 0;
  if (projected > 0 && ledger.reviewsFetched + projected > budget) {
    const room = budget - ledger.reviewsFetched;
    return {
      allowed: false,
      status: 429,
      reason: `This run could return up to ${projected} reviews and only ${room} of the ${budget} monthly budget is left (${ledger.reviewsFetched} used). Raise APIFY_MONTHLY_REVIEW_BUDGET, narrow the run, or wait for ${ledger.month} to roll over.`,
      ledger,
    };
  }

  // force covers the deliberate backfill and a manual "sync now" click.
  if (!options.force && ledger.lastRunAt) {
    // Number(x) || default, not ??: a blanked variable in the Railway UI gives
    // Number("") === 0, which would silently disable the gate.
    const minHours = Number(process.env.SYNC_MIN_INTERVAL_HOURS) || 168;
    // readLedger has already discarded an unparseable value, so this always
    // parses. A future-dated timestamp gives a negative elapsed, which must
    // count as "just ran" rather than blocking every sync forever.
    const elapsedHours = (now.getTime() - Date.parse(ledger.lastRunAt)) / 3600000;
    if (elapsedHours < 0 || elapsedHours < minHours) {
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
  const overlapHours = Number(process.env.SYNC_OVERLAP_HOURS) || 48;
  // Null is the full history and the most expensive run there is, so it is
  // returned only for a genuinely absent timestamp - the first sync, or an
  // explicit backfill. An unparseable one used to land here too and fail open
  // to the full window; readLedger now normalises it to null, which is why the
  // caller must decide, not this function.
  if (!ledger.lastSuccessAt) return null;
  const from = Date.parse(ledger.lastSuccessAt) - overlapHours * 3600000;
  return new Date(Math.min(from, now.getTime())).toISOString().slice(0, 10);
}

export function recordRun(
  ledger: UsageLedger,
  fetched: number,
  newReviews: number,
  now = new Date(),
  billed: { billedUsd?: number; billedItems?: number } = {},
): UsageLedger {
  const at = now.toISOString();
  // Charge the budget for what Apify says it processed, not for what reached us.
  // A run that billed and then broke in transit delivers no rows, and counting
  // that as zero let real spend accumulate outside the cap.
  const charged = Math.max(fetched, Number(billed.billedItems) || 0);
  return {
    ...ledger,
    reviewsFetched: ledger.reviewsFetched + charged,
    runs: ledger.runs + 1,
    lastRunAt: at,
    // Only rows we actually received advance the window. A billed-but-lost run
    // must not move lastSuccessAt, or those reviews are never fetched again.
    lastSuccessAt: fetched > 0 ? at : ledger.lastSuccessAt,
    history: [{ at, reviews: charged, newReviews, ...(typeof billed.billedUsd === "number" ? { costUsd: billed.billedUsd } : {}) }, ...ledger.history].slice(0, HISTORY_LIMIT),
  };
}

/**
 * What the month has actually cost. Sums Apify's own per-run figures where they
 * were recorded and estimates only the remainder, so the total says how much of
 * itself is measured.
 */
export function monthCost(ledger: UsageLedger) {
  let measured = 0;
  let measuredReviews = 0;
  for (const run of ledger.history) {
    if (typeof run.costUsd !== "number") continue;
    measured += run.costUsd;
    measuredReviews += run.reviews;
  }
  const remaining = Math.max(0, ledger.reviewsFetched - measuredReviews);
  return {
    measuredUsd: Math.round(measured * 10000) / 10000,
    estimatedUsd: estimatedCost(remaining),
    totalUsd: Math.round((measured + estimatedCost(remaining)) * 10000) / 10000,
    /** True when every review this month has a real billed figure behind it. */
    fullyMeasured: remaining === 0 && ledger.reviewsFetched > 0,
  };
}
