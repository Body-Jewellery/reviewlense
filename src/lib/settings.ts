import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./store";
import { cleanPlaceId, cleanReviewPanelUrl } from "./google-links";

/** The dot colours globals.css actually has a rule for. */
export const TONES = ["coral", "blue", "green", "gold", "all"];
/**
 * The ones a new studio may be assigned. "all" is the grey dot the sidebar's
 * everything row uses, so it is a valid stored value but never handed out.
 */
export const ASSIGNABLE_TONES = ["coral", "blue", "green", "gold"];

/**
 * name -> value, with both sides validated and anything failing dropped.
 *
 * Keys are constrained as well as values: a branch name becomes an object key
 * here and a React text node in the sidebar, and "__proto__" as a key is the
 * one that is not merely ugly.
 */
function cleanRecord(input: unknown, cleanValue: (value: string) => string): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const name = String(key).replace(/[\r\n]+/g, " ").trim().slice(0, 60);
    if (!name || name === "__proto__" || name === "constructor" || name === "prototype") continue;
    const clean = cleanValue(String(value));
    if (clean) out[name] = clean;
  }
  return out;
}

/**
 * Workspace settings the owner controls, kept on the volume beside artists.json.
 *
 * Everything here used to be a constant in source. Two of them were the worst
 * kind: judgements about this business, invented by a developer, that the owner
 * could not change without a deploy.
 *
 * - **Topics.** Four categories with 44 keywords, and no record anywhere of
 *   where the categories came from. Measured against the live 465 texted
 *   reviews they fire at: Artist experience 69.5%, Jewellery selection 24.7%,
 *   Aftercare 7.5%, Hygiene & safety 7.3% - and **123 reviews (26.5%) match no
 *   topic at all**. The corpus's own frequent themes have no category:
 *   "experience" appears 210 times, "service" 105, "daughter" 55, "ease" 54,
 *   "explained" 52. So the taxonomy is not wrong so much as arbitrary, which is
 *   the owner's call to correct, not mine to guess again.
 *
 *   Worse, deleting a topic used to write localStorage only. It was per-browser,
 *   invisible to the rest of the team, and the server kept tagging every review
 *   anyway - so a "deleted" topic carried on rendering on review cards and in
 *   the CSV export. Only the bar chart disappeared.
 *
 * - **Sentiment cut points.** The star thresholds are a judgement, and there was
 *   no override anywhere: a five-star review reading "I got an infection and it
 *   was botched" scored Positive and nobody could correct it.
 *
 * Seeded so the dashboard works on deploy; once settings.json exists on the
 * volume these defaults are never consulted again.
 */

export type TopicRule = {
  name: string;
  /** Whole-word terms. Matching is word-boundary anchored, never substring. */
  keywords: string[];
};

export type SentimentRules = {
  /** At or below this many stars the review is Negative whatever the text says. */
  negativeAtOrBelow: number;
  /** At or above this, Positive - the reviewer's own verdict outranks our lexicon. */
  positiveAtOrAbove: number;
  /**
   * Where the text takes over from the stars.
   *
   * At or below this rating the word lists decide; above it, and below
   * `positiveAtOrAbove`, the stars stand and only a wholly negative body pulls
   * the review down to Neutral.
   *
   * This is one number rather than a mode because the original code applied two
   * different rules to 4 and 3 stars - "4 stars is still a good review" but "3
   * stars: the text decides" - and a single "let the text decide in the middle"
   * switch could not express that. Either it read a 3-star review with one
   * positive and six negative signals as Positive, or it dragged a satisfied
   * 4-star customer down to Negative. This is the line the owner would actually
   * want to move.
   */
  textDecidesAtOrBelow: number;
};

/**
 * What the dashboard shows before anyone touches a control.
 *
 * The landing filter was hardcoded to "Priority", defined as five stars AND an
 * artist named. That is a reasonable shortlist and a terrible default: it
 * structurally excludes every 1- and 2-star review, so the owner lands on a
 * screen that cannot show them a complaint. The default is now theirs, and the
 * shipped one is "All reviews" - the only value that hides nothing.
 *
 * The window default lived in one browser's localStorage, so it was not a
 * workspace default at all; a new member got 60 days whatever the owner chose.
 */
export type ViewDefaults = {
  /** "All reviews" | "Priority" | "Positive" | "Neutral" | "Negative" */
  defaultFilter: string;
  /** Rolling days for every time window. 0 means all time. */
  defaultWindowDays: number;
};

export const FILTERS = ["All reviews", "Priority", "Positive", "Neutral", "Negative"] as const;

/**
 * The payroll section's own settings. Who-is-who lives on the roster
 * (RosterArtist.shopifyNames); this holds what is not about an artist.
 */
export type PayrollSettings = {
  /** GBP per five-star review naming the artist. null until the owner sets it; a calculation refuses to run without it. */
  ratePerMention: number | null;
  /** Shopify staff who are not artists - front desk, managers - so they earn no review bonus and stop being flagged as undecided. */
  noArtist: string[];
  /** Remembered column choices for the payroll CSV. */
  columns: { name: string; wages: string };
};

/** A rate above this is treated as a typo (5000 for 5.00 would pay thousands per review) and refused. */
export const MAX_RATE = 1000;

export type Settings = {
  topics: TopicRule[];
  sentiment: SentimentRules;
  view: ViewDefaults;
  /**
   * Per-review sentiment corrections, keyed by review id. The escape hatch that
   * did not exist: a misclassified review was only fixable by a code deploy.
   */
  overrides: Record<string, "Positive" | "Neutral" | "Negative">;
  /**
   * Reviews flagged for a staff reward, as `<reviewId>-<artist>`. This lived in
   * localStorage, so it was per-browser: one manager's shortlist was invisible
   * to everyone else and the CSV's reward column differed per exporter.
   *
   * ponytail: last write wins on this array. Fine for a five-person team on an
   * atomic file write; needs per-key writes if that stops being true.
   */
  rewardShortlist: string[];
  /**
   * Per branch, the owner's Google reviews panel - the URL Google puts in the
   * address bar when "All Google reviews" is opened while signed in as the
   * business, with tracking parameters stripped. "Reply on Google" opens it.
   *
   * Keyed by branch name. The id in the fragment is Google's Business Profile
   * location id, which nothing the actor returns can be turned into, so it is
   * supplied here rather than derived. See cleanReviewPanelUrl.
   */
  reviewPanels: Record<string, string>;
  /**
   * Studios the owner added, name -> Google Place ID.
   *
   * Merged over PLACE_IDS rather than replacing it, so the deploy that ships
   * this changes nothing until the owner adds something. The place id is what
   * every paid path needs - the Apify attribution map, the Places fallback and
   * the spend projection all read branchPlaceIds() - so storing it anywhere the
   * sync cannot see would make the whole feature a dead control.
   */
  placeIds: Record<string, string>;
  /** name -> dot colour. Assigned when a studio is added; the owner does not pick. */
  tones: Record<string, string>;
  /**
   * The exact wording every drafted reply closes on.
   *
   * A preference, not a measurement, which is why it lives here rather than in
   * the style measurement. The corpus is split almost evenly - 153 replies end
   * "Team Tish" against 143 "Tish Team", plus one "Tish Lyon Team" and one
   * "Tish Tam" typo - so there is no commonest wording to derive. Handing the
   * model all four made it pick one at random.
   *
   * Empty means fall back to whatever the corpus uses most, which is what the
   * measurement did before this existed.
   */
  replySignOff: string;
  /** Payroll calculation (v0.2.0): the rate, the non-artists, the CSV columns. See PayrollSettings. */
  payroll: PayrollSettings;
  updatedAt: string | null;
};

/**
 * The keywords are carried over verbatim from the TOPIC_PATTERNS they replace,
 * so behaviour does not change on the deploy that makes them editable. Terms
 * that never occur in the corpus are kept deliberately - a topic keyword is
 * prospective vocabulary, unlike an alias for a specific person, which is a
 * claim about that person. Measured non-occurring terms, for the record:
 * cleanliness, safety, spotless, immaculate, heals, artist, artists, therapist.
 */
export const DEFAULT_SETTINGS: Settings = {
  topics: [
    { name: "Hygiene & safety", keywords: ["clean", "cleanliness", "hygiene", "hygienic", "sterile", "sterilised", "sterilized", "safe", "safety", "spotless", "immaculate"] },
    { name: "Aftercare", keywords: ["aftercare", "heal", "heals", "healed", "healing"] },
    { name: "Jewellery selection", keywords: ["jewellery", "jewelry", "gold", "silver", "titanium", "ring", "rings", "stud", "studs", "earring", "earrings", "hoop", "hoops"] },
    { name: "Artist experience", keywords: ["artist", "artists", "piercer", "piercers", "pierced", "piercing", "piercings", "staff", "team", "therapist"] },
  ],
  // These three reproduce the previous hardcoded behaviour exactly - not
  // approximately: 1-2 Negative, 5 Positive, 3 decided by the text, 4 kept
  // Positive unless the body is wholly negative. Verified against the live 465
  // texted reviews (0 verdicts changed) and against the self-check's synthetic
  // 3- and 4-star cases, which is where a single-mode version came apart.
  sentiment: { negativeAtOrBelow: 2, positiveAtOrAbove: 5, textDecidesAtOrBelow: 3 },
  // Not "Priority": that default hid every 1- and 2-star review from the
  // landing screen, which is the opposite of what a review dashboard is for.
  view: { defaultFilter: "All reviews", defaultWindowDays: 60 },
  overrides: {},
  rewardShortlist: [],
  // Supplied by the owner on 04 Sep 2026, one address-bar URL per branch, and
  // cleaned by the same function the Settings row uses. A seed, not a fact
  // about the data: editable and deletable per branch like everything else here.
  // Chosen by the owner on 04 Sep 2026: always this wording, never "Team Tish".
  replySignOff: "Tish Team",
  // No rate by default: it is a pay decision, and the calculation refuses to
  // run until the owner has made it. Nothing here pays anyone on a guess.
  payroll: { ratePerMention: null, noArtist: [], columns: { name: "", wages: "" } },
  // Empty: the five original branches come from PLACE_IDS and BRANCH_TONES, and
  // this is only what the owner has added since.
  placeIds: {},
  tones: {},
  reviewPanels: {
    "Oxford Street": "https://www.google.com/search?q=tish+lyon+oxford+street#mpd=~14265374027253885370/customers/reviews",
    "Liverpool": "https://www.google.com/search?q=tish+lyon+liverpool+reviews#mpd=~987164437302004449/customers/reviews",
    "Trafford": "https://www.google.com/search?q=tish+lyon+trafford+centre+reviews#mpd=~11500655240131191667/customers/reviews",
    "Bluewater": "https://www.google.com/search?q=tish+lyon+bluewater#mpd=~125564005710316940/customers/reviews",
    "Edinburgh": "https://www.google.com/search?q=tish+lyon+edinburgh+reviews#mpd=~262438405673005558/customers/reviews",
  },
  updatedAt: null,
};

const file = () => path.join(process.env.DATA_DIR || ".data", "settings.json");

const cleanStrings = (value: unknown) =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()) : [];

/**
 * A deep copy, always.
 *
 * Both readers used to hand back the module-level default object itself
 * whenever the file was missing - which is the state on a fresh deploy, before
 * anyone has saved anything. The admin routes then mutate what they are given
 * in place (`topics.push`, `artists.push`, `topic.name = ...`,
 * `target.aliases.push`), so the very first edit rewrote the seed inside the
 * running process. Every later read returned the mutated seed, and a "reset to
 * defaults" reset to the corrupted copy. Only a restart cleared it, which is
 * what made this look like a caching problem for a while.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

export function readSettings(): Settings {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<Settings>;
    if (!parsed || typeof parsed !== "object") return clone(DEFAULT_SETTINGS);
    const sentiment = parsed.sentiment;
    const overrides: Settings["overrides"] = {};
    if (parsed.overrides && typeof parsed.overrides === "object") {
      for (const [id, value] of Object.entries(parsed.overrides)) {
        if (value === "Positive" || value === "Neutral" || value === "Negative") overrides[id] = value;
      }
    }
    return {
      // An empty topics array is a legitimate choice - the owner deleted them
      // all - so it must survive, which is why this checks the type not the
      // length. Falling back to the defaults would resurrect deleted topics.
      topics: Array.isArray(parsed.topics)
        ? parsed.topics
            .filter((topic): topic is TopicRule => Boolean(topic) && typeof topic.name === "string" && Boolean(topic.name.trim()))
            .map((topic) => ({ name: topic.name.trim(), keywords: cleanStrings(topic.keywords) }))
        : DEFAULT_SETTINGS.topics,
      sentiment: {
        negativeAtOrBelow: numberIn(sentiment?.negativeAtOrBelow, 0, 5, DEFAULT_SETTINGS.sentiment.negativeAtOrBelow),
        positiveAtOrAbove: numberIn(sentiment?.positiveAtOrAbove, 1, 6, DEFAULT_SETTINGS.sentiment.positiveAtOrAbove),
        textDecidesAtOrBelow: numberIn(sentiment?.textDecidesAtOrBelow, 0, 5, DEFAULT_SETTINGS.sentiment.textDecidesAtOrBelow),
      },
      view: {
        defaultFilter: FILTERS.includes(parsed.view?.defaultFilter as (typeof FILTERS)[number])
          ? (parsed.view!.defaultFilter as string)
          : DEFAULT_SETTINGS.view.defaultFilter,
        defaultWindowDays: numberIn(parsed.view?.defaultWindowDays, 0, 3650, DEFAULT_SETTINGS.view.defaultWindowDays),
      },
      overrides,
      rewardShortlist: cleanStrings(parsed.rewardShortlist),
      // Same rule as topics: an object that is present survives even when it
      // is empty, because the owner clearing every branch is a choice. Only a
      // file written before the field existed falls back to the seed. Every
      // stored value is re-cleaned on read, so a hand-edited file cannot smuggle
      // a non-Google URL into a link other members click.
      // A stored empty string is a real choice - "go back to measuring it" - so
      // this checks the type rather than the truthiness, the way topics does.
      replySignOff: typeof parsed.replySignOff === "string"
        ? parsed.replySignOff.replace(/[\r\n]+/g, " ").trim().slice(0, 40)
        : DEFAULT_SETTINGS.replySignOff,
      // Re-cleaned on read, like reviewPanels: a hand-edited settings.json must
      // not be able to put an unvalidated id into a billed actor input, and the
      // reward route rewrites this whole file, so a field missing from here is
      // erased from the volume on the next shortlist click.
      placeIds: cleanRecord(parsed.placeIds, cleanPlaceId),
      tones: cleanRecord(parsed.tones, (value) => (TONES.includes(value) ? value : "")),
      reviewPanels: parsed.reviewPanels && typeof parsed.reviewPanels === "object" && !Array.isArray(parsed.reviewPanels)
        ? Object.fromEntries(
            Object.entries(parsed.reviewPanels)
              .map(([studio, url]) => [studio.trim(), cleanReviewPanelUrl(String(url))] as const)
              .filter(([studio, url]) => studio && url),
          )
        : clone(DEFAULT_SETTINGS.reviewPanels),
      // A file written before v0.2.0 has no payroll key and reads as the defaults.
      payroll: cleanPayroll(parsed.payroll),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return clone(DEFAULT_SETTINGS);
  }
}

/** Number(x) || fallback, not ??: a blanked field gives NaN, which ?? passes through. */
function numberIn(value: unknown, min: number, max: number, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/** A person's name as a key and a text node: one line, trimmed, bounded. */
export const cleanName = (value: unknown) => String(value ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** Trimmed, non-empty, de-duplicated without regard to case or spacing; the first spelling seen is kept. */
export function cleanNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const name = cleanName(entry);
    const key = name.normalize("NFKC").toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** Accepts a number or a form-field string; anything unusable is null, never a guess. Kept to the penny. */
export function cleanRate(value: unknown): number | null {
  const rate = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > MAX_RATE) return null;
  return Math.round(rate * 100) / 100;
}

export function cleanPayroll(input: unknown): PayrollSettings {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof PayrollSettings, unknown>>;
  const columns = (raw.columns && typeof raw.columns === "object" ? raw.columns : {}) as Partial<Record<"name" | "wages", unknown>>;
  return {
    ratePerMention: cleanRate(raw.ratePerMention),
    noArtist: cleanNameList(raw.noArtist),
    columns: { name: cleanName(columns.name), wages: cleanName(columns.wages) },
  };
}

export function writeSettings(settings: Settings) {
  writeJson(file(), { ...settings, updatedAt: new Date().toISOString() });
}
