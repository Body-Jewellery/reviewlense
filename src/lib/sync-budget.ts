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
 * Per-place review ceilings. Here rather than at the three call sites that used
 * to spell them out, because these numbers are load-bearing in two directions at
 * once: the gate projects the spend from them and the actor is *sent* them. A
 * copy that drifts means the gate protects a different run than the one that
 * runs. `|| n` not `??`: a blanked Railway variable gives Number("") === 0.
 */
export function routineMaxReviews() {
  return Number(process.env.APIFY_MAX_REVIEWS) || 50;
}

export function backfillMaxReviews() {
  return Number(process.env.APIFY_BACKFILL_MAX) || 5000;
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

/**
 * How far a ledger timestamp may sit in the future before it is treated as
 * corruption rather than as clock skew. Both timestamps are written from this
 * process's own `new Date()`, so anything meaningfully ahead of now is either a
 * host clock that jumped or a hand-edited file.
 */
function skewToleranceHours() {
  return Number(process.env.SYNC_CLOCK_SKEW_TOLERANCE_HOURS) || 1;
}

/** Positive when the timestamp claims to be in the future. 0 when absent. */
function hoursAhead(value: string | null, now: Date) {
  return value ? (Date.parse(value) - now.getTime()) / 3600000 : 0;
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

  // M17. A future-dated lastRunAt has no upper bound on the block it causes: the
  // interval gate reads a negative elapsed, calls it "just ran", and keeps
  // calling it that until real time catches up - years, for a clock that jumped
  // to 2030. Discard it instead and say so. Discarding fails OPEN on the
  // interval, which is deliberate and self-healing: the monthly budget still
  // applies, and the first run rewrites lastRunAt to a real value, so the gate
  // works again from then on. Blocking never repairs itself.
  const tolerance = skewToleranceHours();
  const runAhead = hoursAhead(ledger.lastRunAt, now);
  if (runAhead > tolerance) {
    console.warn(`[sync-budget] lastRunAt ${ledger.lastRunAt} is ${Math.round(runAhead)}h in the FUTURE (tolerance ${tolerance}h). Treating it as absent, so the minimum-interval gate is off until the next run rewrites it. Check the host clock and ${file()}.`);
    ledger.lastRunAt = null;
  }
  // lastSuccessAt is only warned about, never discarded: reviewsStartDate already
  // clamps it to today, so a future value costs one cheap same-day window,
  // whereas null there means the full history - the most expensive run there is.
  const successAhead = hoursAhead(ledger.lastSuccessAt, now);
  if (successAhead > tolerance) {
    console.warn(`[sync-budget] lastSuccessAt ${ledger.lastSuccessAt} is ${Math.round(successAhead)}h in the FUTURE (tolerance ${tolerance}h). Kept - the start date is clamped to today - but new reviews will be missed until it passes. Check the host clock and ${file()}.`);
  }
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

/**
 * The forced-run acknowledgement (M11). Present on an ALLOWED gate, which is the
 * one asymmetry in this type: a forced run inside the minimum interval is a
 * legitimate thing to want, so the gate does not refuse it - but it must not
 * bill silently either. An HTTP caller that sees this MUST NOT spend; it returns
 * 428 with these numbers and waits for `confirm=1`.
 *
 * ponytail: one caller (src/app/api/sync/route.ts), so an advisory field is
 * enough. If a second caller of checkGate ever appears, make it a third arm of
 * the union so ignoring it stops compiling.
 */
export type ForcedRunConfirmation = {
  required: true;
  /** Query parameter that acknowledges the cost and lets the run proceed. */
  acknowledgeParam: "confirm=1";
  reason: string;
  lastRunAt: string;
  hoursSinceLastRun: number;
  minIntervalHours: number;
  /** Ceiling this run could return, from the caller's own projection. */
  projectedReviews: number;
  /** What that ceiling costs at the current rate. 0 when no projection was given. */
  estimatedCostUsd: number;
};

export type Gate =
  | { allowed: true; ledger: UsageLedger; confirm?: ForcedRunConfirmation }
  | { allowed: false; status: number; reason: string; ledger: UsageLedger };

/**
 * Decides whether a paid sync may run. Server side on purpose: it then applies
 * to the scheduled job, a manual dashboard click and a stray curl alike, rather
 * than living in one caller that can be bypassed.
 */
export function checkGate(options: { force?: boolean; now?: Date; projectedReviews?: number; acknowledged?: boolean } = {}): Gate {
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

  // Number(x) || default, not ??: a blanked variable in the Railway UI gives
  // Number("") === 0, which would silently disable the gate.
  const minHours = Number(process.env.SYNC_MIN_INTERVAL_HOURS) || 168;
  // readLedger has already discarded an unparseable value and anything more than
  // the skew tolerance in the future, so this parses and cannot be wildly
  // negative. Clamped at 0 anyway: a timestamp a few minutes ahead of this clock
  // is ordinary skew, and a negative elapsed used to leak into `wait` below and
  // print "next run in about 8760000h" (M17).
  // Infinity, not null, for "never run": it is the honest elapsed time and it
  // keeps every comparison below a plain number comparison.
  const elapsedHours = ledger.lastRunAt ? Math.max(0, (now.getTime() - Date.parse(ledger.lastRunAt)) / 3600000) : Infinity;
  const insideInterval = elapsedHours < minHours;

  // force covers the deliberate backfill and a manual "sync now" click.
  if (!options.force && insideInterval) {
    const wait = Math.ceil(minHours - elapsedHours);
    return {
      allowed: false,
      status: 425,
      reason: `Last sync was ${Math.floor(elapsedHours)}h ago and SYNC_MIN_INTERVAL_HOURS is ${minHours}. Next run in about ${wait}h.`,
      ledger,
    };
  }

  // M11. The dashboard sends force=1 on every click, so the interval never
  // applied to a human - and a page refresh clears the client's own "syncing"
  // flag, so repeated clicks each started a billed run with no brake and no
  // feedback. A deliberate click should still work, so this does not refuse it:
  // it hands the caller the two facts needed to ask first - how recently the
  // last run was and what this one could cost - and requires confirm=1.
  if (options.force && insideInterval && !options.acknowledged && ledger.lastRunAt) {
    const projectedReviews = Number(options.projectedReviews) || 0;
    const hoursSinceLastRun = Math.round(elapsedHours * 10) / 10;
    return {
      allowed: true,
      ledger,
      confirm: {
        required: true,
        acknowledgeParam: "confirm=1",
        reason: `A sync ran ${hoursSinceLastRun}h ago and SYNC_MIN_INTERVAL_HOURS is ${minHours}. This run could return up to ${projectedReviews} reviews (about $${estimatedCost(projectedReviews)}), and Apify bills per review returned. Repeat with confirm=1 to spend it anyway.`,
        lastRunAt: ledger.lastRunAt,
        hoursSinceLastRun,
        minIntervalHours: minHours,
        projectedReviews,
        estimatedCostUsd: estimatedCost(projectedReviews),
      },
    };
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
