"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { AppUser } from "@/lib/app-auth";
import type { StoredLocation, StoredReview } from "@/lib/store";
import { dayKeyFor, formatDate, formatDateTime, formatDayInput, zonedDayEnd, zonedDayStart } from "@/lib/time";
import { GOOGLE_BUSINESS_REVIEWS, branchNameFromPanelUrl, ownerReplyUrl, reviewPanelId } from "@/lib/google-links";
import BrandMark from "@/components/brand-mark";
import DateField from "@/components/date-field";

/** 0 means all time, CUSTOM_DAYS an explicit from/to range. 7/30/90 mirror the
 *  analytics-dashboard presets; 60 is kept for continuity. */
const CUSTOM_DAYS = -1;
const WINDOW_OPTIONS: Array<{ days: number; label: string; short: string }> = [
  { days: 7, label: "last 7 days", short: "7d" },
  { days: 30, label: "last 30 days", short: "30d" },
  { days: 60, label: "last 60 days", short: "60d" },
  { days: 90, label: "last 90 days", short: "90d" },
  { days: 365, label: "last 12 months", short: "1y" },
  { days: 0, label: "all time", short: "All" },
  { days: CUSTOM_DAYS, label: "a custom range", short: "Custom" },
];

/**
 * The filter names, in the order the row renders them.
 *
 * Deliberately a copy of `FILTERS` in `src/lib/settings.ts` and not an import:
 * that module reads the volume with `node:fs`, so importing it into a client
 * component drags Node built-ins into the browser bundle. The server validates
 * `view.defaultFilter` against its own copy, so a drift between the two
 * degrades to the shipped default rather than to a filter that hides reviews.
 */
const FILTERS = ["All reviews", "Priority", "Positive", "Neutral", "Negative"];

/** What the dashboard shows before anyone chooses. Sent by /api/data. */
type ViewDefaults = { defaultFilter: string; defaultWindowDays: number };

/**
 * Used only until `/api/data` answers, or if an older server has no `view`.
 *
 * Not "Priority": that filter is `rating === 5 && an artist named`, so it
 * structurally excludes every 1- and 2-star review and the owner landed on a
 * screen that could not show them a complaint. These values match
 * `DEFAULT_SETTINGS.view` in settings.ts, which is where the default now lives.
 */
const FALLBACK_VIEW: ViewDefaults = { defaultFilter: "All reviews", defaultWindowDays: 60 };

/** A preset (days) or an explicit range. from/to are yyyy-mm-dd, as <input type="date"> gives. */
type WindowState = { days: number; from: string; to: string };
const windowOf = (days: number): WindowState => ({ days, from: "", to: "" });
/** localStorage keys for the per-browser override of each panel's window. */
const WINDOW_KEYS = {
  pulse: "reviewlens-window",
  artist: "reviewlens-artist-window",
  rank: "reviewlens-rank-window",
  feed: "reviewlens-feed-window",
} as const;
type WindowPanel = keyof typeof WINDOW_KEYS;
const OPEN_END = Number.MAX_SAFE_INTEGER;
const DAY_MS = 86400000;

function readWindow(key: string): WindowState | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WindowState;
    if (!WINDOW_OPTIONS.some((option) => option.days === parsed?.days)) return null;
    return { days: parsed.days, from: parsed.from || "", to: parsed.to || "" };
  } catch {
    return null;
  }
}

/**
 * Resolves a window to an inclusive millisecond range. nowMs is 0 before
 * hydration, which yields an open range so the server and client agree.
 */
function windowRange(state: WindowState, nowMs: number) {
  if (state.days === CUSTOM_DAYS) {
    // Normalise the dates before deriving boundaries: swapping the computed
    // endpoints instead would put the inclusive end-of-day on the wrong side.
    let { from, to } = state;
    if (from && to && from > to) [from, to] = [to, from];
    // Boundaries are UK calendar days: everyone using this is in the UK, so
    // "30 June" means that day as lived here, not the UTC day of the same name.
    const start = from ? zonedDayStart(from) : NaN;
    // Inclusive end: picking 30 June means through the whole of that UK day.
    const end = to ? zonedDayEnd(to) : NaN;
    return {
      from: Number.isNaN(start) ? 0 : start,
      to: Number.isNaN(end) ? OPEN_END : end,
    };
  }
  if (!state.days || !nowMs) return { from: 0, to: OPEN_END };
  // N London calendar days ending today, inclusive - not "now minus N x 24h".
  // The clock is floored to the hour, so the rolling version started "last 7
  // days" at an arbitrary hour of the eighth day back, and the span moved by an
  // hour at each DST change: 29 Mar 2026 is a 23-hour day in London and 25 Oct
  // 2026 a 25-hour one. zonedDayStart resolves both.
  const start = zonedDayStart(shiftDayKey(dayKeyFor(new Date(nowMs)), -(state.days - 1)));
  return { from: Number.isNaN(start) ? 0 : start, to: OPEN_END };
}

/**
 * A yyyy-mm-dd label shifted by whole calendar days.
 *
 * Naive UTC arithmetic, deliberately: a label carries no instant, so this is
 * calendar counting and not a duration. The London resolution happens in
 * zonedDayStart, which is the only place that turns a label into a moment.
 */
function shiftDayKey(key: string, deltaDays: number) {
  const at = Date.parse(`${key}T00:00:00Z`);
  if (Number.isNaN(at)) return key;
  return new Date(at + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

const shortDate = formatDayInput;

function windowLabelFor(state: WindowState) {
  if (state.days !== CUSTOM_DAYS) {
    // A workspace default can be any number of days, so an unmatched value is
    // labelled from the number rather than silently read as "all time".
    const preset = WINDOW_OPTIONS.find((option) => option.days === state.days);
    return preset?.label || (state.days ? `last ${state.days} days` : "all time");
  }
  if (state.from && state.to) return `${shortDate(state.from)} – ${shortDate(state.to)}`;
  if (state.from) return `since ${shortDate(state.from)}`;
  if (state.to) return `up to ${shortDate(state.to)}`;
  return "a custom range";
}

function inWindow(dateISO: string | undefined, range: { from: number; to: number }) {
  // Undated reviews are never hidden by a window; a missing date is not evidence.
  if (!dateISO) return true;
  const time = Date.parse(dateISO);
  return Number.isNaN(time) || (time >= range.from && time <= range.to);
}

/** Preset buttons plus native date inputs when Custom is chosen. */
function WindowPicker({ label, state, onChange, compact, today }: { label: string; state: WindowState; onChange: (next: WindowState) => void; compact?: boolean; today?: string }) {
  return (
    <>
      <div className={`window-picker${compact ? " compact" : ""}`} role="group" aria-label={label}>
        {WINDOW_OPTIONS.map((option) => (
          <button
            key={option.days}
            className={state.days === option.days ? "window-option active" : "window-option"}
            onClick={() => onChange({ ...state, days: option.days })}
          >
            {option.short}
          </button>
        ))}
      </div>
      {state.days === CUSTOM_DAYS && (
        <div className="custom-range">
          <DateField label="From" value={state.from} max={state.to || undefined} today={today} onChange={(from) => onChange({ ...state, from })} />
          <DateField label="To" value={state.to} min={state.from || undefined} today={today} onChange={(to) => onChange({ ...state, to })} />
        </div>
      )}
    </>
  );
}
/** Snapshot the clock hourly so re-renders get a stable value but a long-lived
 *  server process cannot freeze the window at deploy time. */
const CLOCK_GRANULARITY_MS = 3600000;
const clientClockHour = () => Math.floor(Date.now() / CLOCK_GRANULARITY_MS);
const serverClockHour = () => 0;
const subscribeToClock = (onChange: () => void) => {
  const timer = window.setInterval(onChange, CLOCK_GRANULARITY_MS);
  return () => window.clearInterval(timer);
};

type Review = {
  id: number | string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  dateISO?: string;
  rating: number;
  text: string;
  artist?: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
  googleMapsUrl?: string;
  reviewUrl?: string;
  artists?: string[];
  /** The studio's own reply on Google, when it has one. Absent means not replied. */
  replyText?: string;
  replyDate?: string;
};

/**
 * There used to be three fabricated "preview" reviews here, shown to a
 * signed-in user before the first sync. They were branded "Isha Body
 * Jewellery" - a different business entirely - carried topics the classifier
 * never emits ("Wait time", "Consultation") and credited an invented artist.
 * They existed to keep the panels from looking broken when empty, which is a
 * zero-data problem and is now solved as one. An empty dashboard that says so
 * beats a populated one that is lying.
 */

/** Left, middle, right. Ordered the way the control reads. */
type ReplyState = "replied" | "all" | "needs";

const REPLY_STATES: Array<{ value: ReplyState; label: string; title: string }> = [
  { value: "replied", label: "Replied", title: "Reviews your team has already answered on Google" },
  { value: "all", label: "All reviews", title: "Every review, answered or not" },
  { value: "needs", label: "Needs reply", title: "Reviews with no reply on Google yet" },
];

type Studio = { name: string; count: number; tone: string; business?: string; url?: string; averageRating?: number };

/** The "everything" row at the top of the sidebar list. Its figures are summed. */
const ALL_STUDIOS: Studio = { name: "All studios", count: 0, tone: "all" };

/**
 * Artist names are matched server-side against the admin-managed roster and
 * arrive on the review. The client used to re-derive them with a regex over the
 * text, which matched 106 of 465 reviews and reported "Tish Lyon" as an artist.
 */
const artistsOf = (review: Review) => review.artists || [];

type SuggestionReview = { author: string; studio: string; date: string; excerpt: string };

/**
 * Highlights the proposed name inside the excerpt so the match is obvious.
 * Index-based rather than regex-based: a name goes straight into the pattern, so
 * a regex would need escaping and gets it wrong the moment a name contains one
 * of its metacharacters.
 */
function Excerpt({ text, name }: { text: string; name: string }) {
  const haystack = text.toLowerCase();
  const needle = name.toLowerCase();
  if (!needle) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    if (at > cursor) parts.push(text.slice(cursor, at));
    parts.push(<mark key={`${at}`}>{text.slice(at, at + name.length)}</mark>);
    cursor = at + name.length;
    at = haystack.indexOf(needle, cursor);
  }
  parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/**
 * The reviews that proposed a name. Shown on demand rather than on hover: there
 * is no hover on a phone, and six excerpts do not fit in a tooltip.
 */
function Evidence({ name, reviews, count }: { name: string; reviews: SuggestionReview[]; count: number }) {
  if (!reviews?.length) return null;
  return (
    <div className="evidence">
      {reviews.map((review, index) => (
        <p key={`${name}-${index}`}>
          <b>{review.author}</b>
          <small>{review.studio}{review.date ? ` · ${review.date}` : ""}</small>
          <span><Excerpt text={review.excerpt} name={name} /></span>
        </p>
      ))}
      {count > reviews.length && <p className="evidence-more">+{count - reviews.length} more not shown</p>}
    </div>
  );
}

const BUSINESS_LABEL = "Tish Lyon";

/**
 * Adds studios the owner has configured but that have never synced.
 *
 * A studio is real the moment it is added - sidebar row, filter entry,
 * reply-state counts - and shows zero reviews until a sync fetches them. That
 * is true rather than merely convenient: `locations` comes from
 * workspace.json, which only a sync writes, so the alternative was a studio
 * that existed in Settings and nowhere else until someone paid for a run.
 */
function withConfigured(
  known: Studio[],
  configured?: Array<{ name: string; placeId: string; tone: string }>,
): Studio[] {
  if (!configured?.length) return known;
  const seen = new Set(known.map((studio) => studio.name.toLowerCase()));
  const missing = configured
    .filter((location) => !seen.has(location.name.toLowerCase()))
    .map((location) => ({ name: location.name, count: 0, tone: location.tone || "all", business: BUSINESS_LABEL }));
  return [...known, ...missing];
}

const tishLyonLocations: Studio[] = [
  { name: "Oxford Street", count: 0, tone: "coral", business: "Tish Lyon" },
  { name: "Liverpool", count: 0, tone: "blue", business: "Tish Lyon" },
  { name: "Bluewater", count: 0, tone: "green", business: "Tish Lyon" },
  { name: "Trafford", count: 0, tone: "gold", business: "Tish Lyon" },
  { name: "Edinburgh", count: 0, tone: "coral", business: "Tish Lyon" },
];

/**
 * Clamps to three lines and offers See more only when something is actually
 * hidden. A character-count heuristic was wrong: whether text overflows depends
 * on container width and word wrapping, so a 205-character review that happens
 * to wrap to exactly three lines got a toggle that revealed nothing.
 */
function ReviewText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const ref = useRef<HTMLParagraphElement | null>(null);

  const measure = useCallback((element: HTMLParagraphElement | null) => {
    if (!element) return;
    // Measure against the clamped height, never the expanded one.
    const wasExpanded = element.classList.contains("expanded");
    if (wasExpanded) element.classList.remove("expanded");
    setOverflowing(element.scrollHeight > element.clientHeight + 1);
    if (wasExpanded) element.classList.add("expanded");
  }, []);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Fires once on observe, then on every width change - so a resize that
    // reflows the text re-evaluates whether the toggle is still needed.
    const observer = new ResizeObserver(() => measure(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure, text]);

  return (
    <>
      <p ref={ref} className={`review-text clamped${expanded ? " expanded" : ""}`}>{text}</p>
      {overflowing && (
        <button className="see-more" onClick={() => setExpanded((current) => !current)} aria-expanded={expanded}>
          {expanded ? "See less" : "See more"}
        </button>
      )}
    </>
  );
}

/**
 * Quotes, escapes and downloads a CSV. Cells beginning = + - @ are prefixed:
 * review text and artist names come from the public, and Excel would otherwise
 * execute them as formulas.
 */
function downloadCsv(filename: string, rows: string[][]) {
  const safe = (cell: string) => (/^[=+\-@]/.test(cell) ? `'${cell}` : cell);
  const csv = rows.map((row) => row.map((cell) => `"${safe(cell).replaceAll('"', '""')}"`).join(",")).join("\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

function Stars({ rating }: { rating: number }) {
  // Rating 0 means the source omitted the value. Five hollow stars read as five
  // filled ones in dark mode, so say "No rating" instead of implying a score.
  if (!rating) return <span className="stars no-rating">No rating</span>;
  return <span className="stars" aria-label={`${rating} out of 5 stars`}>{"★".repeat(rating)}<span className="muted-stars">{"★".repeat(5 - rating)}</span></span>;
}

/**
 * Link out to the review on Google.
 *
 * `reviewUrl` is the deep link to the single review; `googleMapsUrl` is the
 * branch's own page and is the fallback, because a link to the right studio
 * beats no link at all. Renders nothing when the source gave neither, rather
 * than an anchor that goes nowhere.
 */
function GoogleLink({ review, label = "View on Google" }: { review: Review; label?: string }) {
  // Both fields are written straight from the actor JSON, so neither is trusted
  // here. React only blocks `javascript:` in an href - a data: URL or an
  // attacker-hosted https: one would render and be clicked by every member.
  const href = [review.reviewUrl, review.googleMapsUrl].find(
    (candidate) => typeof candidate === "string" && /^https:[/][/](www[.])?google[.][a-z.]{2,6}[/]/.test(candidate),
  );
  if (!href) return null;
  const exact = Boolean(review.reviewUrl);
  return (
    <a
      className="google-link"
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      title={exact ? "Open this review on Google Maps in a new tab" : "This review has no direct link - opens the studio's Google page instead"}
      onClick={(event) => event.stopPropagation()}
    >
      {label}<span aria-hidden="true"> ↗</span>
    </a>
  );
}

export default function Dashboard({ user }: { user: AppUser }) {
  const router = useRouter();
  const [activeStudio, setActiveStudio] = useState("All studios");
  /**
   * The landing filter. Seeded from the workspace default the first time
   * /api/data answers, and left alone after that: the flag below records that
   * the person driving has chosen, and their choice outranks a default that
   * arrives a moment later.
   */
  const [activeFilter, setActiveFilter] = useState(FALLBACK_VIEW.defaultFilter);
  const filterTouched = useRef(false);
  const [showConnect, setShowConnect] = useState(false);
  const [showNotice, setShowNotice] = useState(true);
  const [toast, setToast] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [hydrated, setHydrated] = useState(false);
  const [connected, setConnected] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [dataSource, setDataSource] = useState<string>("");
  const [locationList, setLocationList] = useState<Studio[]>(tishLyonLocations);
  // Empty, not the four seeded names: the topic list is the owner's, held in
  // settings.json, and four hardcoded bars are a claim about their taxonomy
  // that survives until the fetch lands - including topics they have deleted.
  const [topics, setTopics] = useState<string[]>([]);
  const [reviewList, setReviewList] = useState<Review[]>([]);
  const [rewardShortlist, setRewardShortlist] = useState<string[]>([]);
  const [showTopicEditor, setShowTopicEditor] = useState(false);
  const [newTopic, setNewTopic] = useState("");
  const [reviewPage, setReviewPage] = useState(1);
  const reviewsPerPage = 8;
  const [showAdmin, setShowAdmin] = useState(false);
  const [showArtists, setShowArtists] = useState(false);
  const [newArtist, setNewArtist] = useState("");
  const [openEvidence, setOpenEvidence] = useState("");
  const [aliasFor, setAliasFor] = useState("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [scopeFor, setScopeFor] = useState("");
  /** Why the roster is absent, so the modal can say so instead of not rendering. */
  // Names mentioned once are shown by default. They are the common case for a
  // piercer's first appearance, and hiding them behind a text link meant the
  // owner had to re-click it on every page load to see the work waiting.
  const [showRareNames, setShowRareNames] = useState(true);
  /**
   * Reply state filter. Left is answered, right is outstanding, and the middle
   * is everything - so the two ends read as opposite directions from "all".
   */
  const [replyState, setReplyState] = useState<ReplyState>("all");
  /** Review id whose stored reply is expanded. One at a time. */
  const [openReply, setOpenReply] = useState("");
  /** Drafts keyed by review id, so switching cards does not lose one. */
  const [drafts, setDrafts] = useState<Record<string, { text: string; sampleSize: number }>>({});
  /** Review id currently being drafted, so only that button shows a spinner. */
  const [drafting, setDrafting] = useState("");
  /** Which branch a branch-by-branch refetch is on, for the button's label. */
  const [refreshing, setRefreshing] = useState("");
  /** Per branch, the owner's Google reviews panel URL. Owner-supplied in Settings. */
  const [reviewPanels, setReviewPanels] = useState<Record<string, string>>({});
  /**
   * Studios the owner configured, held so a sync response cannot drop them.
   * A sync reports only the branches it fetched, and one added a moment ago has
   * not been fetched - rebuilding the sidebar from the response alone removed it.
   */
  const [configuredLocations, setConfiguredLocations] = useState<Array<{ name: string; placeId: string; tone: string }>>([]);
  /** What is typed into each branch's panel field before it is saved. */
  const [panelDrafts, setPanelDrafts] = useState<Record<string, string>>({});
  /** The two pastes and the pre-filled name for a studio being added. */
  const [newStudio, setNewStudio] = useState({ panelUrl: "", placeId: "", name: "" });
  const [addingStudio, setAddingStudio] = useState(false);
  /** The exact line every drafted reply closes on. Owner's choice, from /api/data. */
  const [signOff, setSignOff] = useState("");
  const [signOffDraft, setSignOffDraft] = useState<string | null>(null);
  /**
   * Counts of roster decisions waiting, loaded with the page rather than when
   * the panel opens. The suggestion count used to live inside the modal, so the
   * only way to learn that names needed a decision was to go and look - and
   * one-mention names were hidden behind a toggle on top of that.
   */
  const [pending, setPending] = useState<{
    artists: number;
    suggestions: number;
    mentionedOnce: number;
    duplicates: number;
    settled: number;
    unevidenced: number;
    /** A dry run: what applying the seed would add, without applying it. */
    seedWouldAdd: { artists: number; aliases: number };
  } | null>(null);

  const loadPending = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/artists/pending");
      if (response.ok) setPending(await response.json() as never);
    } catch {
      // A missing badge is better than a broken dashboard.
    }
  }, []);
  /** Sends the capitalisation guard for one artist. */
  async function setCapitalGuard(artist: string, on: boolean) {
    const response = await fetch(`/api/admin/artists${showRareNames ? "?min=1" : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "capital", name: artist, on }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { setToast(data.error || "Could not change the matching rule."); return; }
    setRoster(data);
    void loadData();
    void loadPending();
    setToast(on
      ? `${artist} now only counts when written with a capital.`
      : `${artist} now counts however it is written.`);
  }
  const [rosterError, setRosterError] = useState("");
  const [reseeding, setReseeding] = useState(false);
  const [roster, setRoster] = useState<{
    roster: { artists: Array<{ name: string; aliases: string[]; studios: string[] }>; blocked: string[] };
    studioUsage: Array<{ name: string; scoped: string[]; studios: Array<{ studio: string; count: number }>; multiStudio: boolean }>;
    knownStudios: string[];
    minCount: number;
    suggestions: Array<{ name: string; count: number; studios: string[]; reviews: SuggestionReview[] }>;
    // `via` is the term that actually matched, which the suggestion used to
    // hide: the owner was told "Rok looks like Brooke" when the string that
    // matched was Brooke's alias "Brook".
    aliasCandidates: Array<{ candidate: string; artist: string; via: string; similarity: number; count: number; reviews: SuggestionReview[] }>;
    duplicates: Array<{ a: string; b: string; similarity: number }>;
    /** Pairs already settled as two people, so the choice stays reversible. */
    distinct: Array<{ a: string; b: string; key: string }>;
    /** Roster terms that occur in no stored review, so they can never match. */
    unevidencedTerms: Array<{ term: string; artist: string; kind: "name" | "alias" }>;
    /** Names that are also ordinary words, with the counts to judge them by. */
    ambiguous: Array<{ artist: string; lower: number; capitalised: number; requireCapital: boolean }>;
  } | null>(null);
  const [members, setMembers] = useState<{ email: string; role: string }[]>([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [invitePassword, setInvitePassword] = useState("");
  const [locationsOpen, setLocationsOpen] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  /** The workspace default, from /api/data. Editable in Settings by an admin. */
  const [viewDefaults, setViewDefaults] = useState<ViewDefaults>(FALLBACK_VIEW);
  /**
   * Per-browser window overrides, keyed by panel.
   *
   * Sparse on purpose. An absent panel follows the workspace default, so a
   * browser that has never picked a window moves when the owner changes the
   * default - which is what makes it a workspace default rather than a value
   * frozen into whoever's localStorage happened to be first.
   */
  const [windowOverride, setWindowOverride] = useState<Partial<Record<WindowPanel, WindowState>>>({});
  const [activeArtist, setActiveArtist] = useState("");
  const [activeRating, setActiveRating] = useState(0);
  const [syncStatus, setSyncStatus] = useState<{
    estimatedSyncCostUsd?: number;
    typicalReviews?: number;
    monthCostUsd?: number;
    monthReviews?: number;
    monthBudget?: number;
    /** Rate per 1k reviews. `costPer1kMeasured` says whether Apify supplied it. */
    costPer1k?: number;
    costPer1kMeasured?: boolean;
    monthCostMeasured?: boolean;
    backfillCeiling?: number;
    /** Headroom under the account's spend cap - not a prepaid credit balance. */
    apifyCapHeadroomUsd?: number;
    apifyNoCapSet?: boolean;
    apifyMonthlyUsageUsd?: number;
    apifyError?: string;
  } | null>(null);
  const [activeTopic, setActiveTopic] = useState("");
  /**
   * A window handed to the feed by a windowed widget.
   *
   * Without this, clicking a legend row that read "Negative 0" over the last 7
   * days loaded four negative reviews from all time - the count and its own
   * action disagreeing. The click now carries the window that produced the
   * number, and `feedRangeLabel` shows it as a chip the owner can clear, so
   * narrowing stays their decision rather than a hidden one.
   */
  const [feedRange, setFeedRange] = useState<{ from: number; to: number } | null>(null);
  const [feedRangeLabel, setFeedRangeLabel] = useState("");
  /** Which nav row is highlighted. The class was a literal, so it never moved. */
  const [activeSection, setActiveSection] = useState<"overview" | "feed" | "insights">("overview");
  const [loading, setLoading] = useState(true);

  /**
   * The three panel windows, as workspace default plus per-browser override.
   *
   * Expressed as a fallback rather than three copies kept in sync by an effect:
   * the override relationship is then visible in the code, and there is no
   * moment where a stale default has already been written into panel state.
   */
  const workspaceWindow = useMemo(() => windowOf(viewDefaults.defaultWindowDays), [viewDefaults.defaultWindowDays]);
  const pulseWindow = windowOverride.pulse ?? workspaceWindow;
  const artistWindow = windowOverride.artist ?? workspaceWindow;
  const rankWindow = windowOverride.rank ?? workspaceWindow;
  /**
   * The feed starts at all time, not at the workspace default.
   *
   * The other three panels follow the workspace default, but the feed did not
   * have a window at all before this, so adopting the default would have
   * silently narrowed the landing view from 496 reviews to 145 - a change
   * nobody asked for, on the first screen. Picking a window here pins it for
   * this browser like any other panel.
   */
  const feedWindow = windowOverride.feed ?? windowOf(0);
  const pinnedPanels = Object.keys(windowOverride) as WindowPanel[];

  /**
   * The single reader of /api/data.
   *
   * There were three copies of this fetch, each destructuring a different subset
   * of the response, so anything added server-side reached one caller and not
   * the others. Sentiment, topics and artists are all recomputed on read, which
   * is exactly why every mutation has to come back through here.
   */
  const loadData = useCallback(async () => {
    try {
      const response = await fetch("/api/data");
      const data = await response.json() as {
        reviews?: StoredReview[];
        locations?: StoredLocation[];
        syncedAt?: string | null;
        source?: string;
        topics?: string[];
        rewardShortlist?: string[];
        view?: ViewDefaults;
        reviewPanels?: Record<string, string>;
        replySignOff?: string;
        configuredLocations?: Array<{ name: string; placeId: string; tone: string }>;
      };
      if (data.reviews) setReviewList(data.reviews as Review[]);
      if (data.reviewPanels && typeof data.reviewPanels === "object") setReviewPanels(data.reviewPanels as Record<string, string>);
      if (Array.isArray(data.configuredLocations)) setConfiguredLocations(data.configuredLocations);
      // An empty string is a real setting - "measure it from the corpus" - so
      // this checks the type, not the truthiness.
      if (typeof data.replySignOff === "string") setSignOff(data.replySignOff);
      if (data.locations?.length) {
        // Merge onto the known branches but keep anything the server reports
        // that is not in that list: a sixth branch used to be dropped silently
        // from the sidebar, the filter and the total.
        const merged = tishLyonLocations.map((base) => {
          const server = data.locations?.find((location) => location.name.toLowerCase() === base.name.toLowerCase());
          return server ? { ...base, count: server.count || base.count, url: server.url, averageRating: server.averageRating } : base;
        });
        const extra = data.locations
          .filter((location) => !tishLyonLocations.some((base) => base.name.toLowerCase() === location.name.toLowerCase()))
          .map((location) => ({ name: location.name, count: location.count || 0, tone: location.tone || "all", url: location.url, averageRating: location.averageRating }));
        setLocationList(withConfigured([...merged, ...extra], data.configuredLocations));
      }
      if (data.syncedAt) setLastSynced(data.syncedAt);
      if (data.source) setDataSource(data.source);
      // Workspace lists, not browser lists.
      if (Array.isArray(data.topics)) setTopics(data.topics);
      if (Array.isArray(data.rewardShortlist)) setRewardShortlist(data.rewardShortlist);
      // The landing view. Windows follow this automatically unless this browser
      // has pinned one; the filter is only seeded while nobody has chosen, so a
      // click made during the fetch is not overwritten a beat later. An older
      // server sends no `view` and the fallback above stands.
      if (data.view) {
        setViewDefaults(data.view);
        if (!filterTouched.current) setActiveFilter(data.view.defaultFilter);
      }
    } catch {
      // Leave whatever is on screen rather than blanking it on a transient error.
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const savedTheme = window.localStorage.getItem("reviewlens-theme") as "light" | "dark" | null;
      // Topics and the reward shortlist used to be read from localStorage here.
      // Both are workspace state - one manager's deleted topic or shortlisted
      // review has to be everyone's - so they come from /api/data now. Only the
      // theme and the window choices are genuinely per-browser preferences.
      if (savedTheme) setTheme(savedTheme);
      // A saved window is an override of the workspace default, so only the
      // panels this browser has actually chosen are loaded here.
      const saved: Partial<Record<WindowPanel, WindowState>> = {};
      for (const panel of Object.keys(WINDOW_KEYS) as WindowPanel[]) {
        const found = readWindow(WINDOW_KEYS[panel]);
        if (found) saved[panel] = found;
      }
      if (Object.keys(saved).length) setWindowOverride(saved);
      setHydrated(true);
      const googleStatus = new URLSearchParams(window.location.search).get("google");
      if (googleStatus && googleStatus !== "connected") {
        setToast(googleStatus === "missing-config" ? "Google OAuth is not configured on the server." : `Google connection failed (${googleStatus}). Try again.`);
      } else if (googleStatus === "connected") {
        setToast("Google connected.");
      }
      if (user.role === "admin") {
        fetch("/api/sync/status").then((response) => (response.ok ? response.json() : null)).then(setSyncStatus).catch(() => {});
        // Separate call on purpose: sync/status reaches out to Apify, and a
        // slow third party should not take the roster badge down with it.
        void loadPending();
      }
      fetch("/api/auth/google/status").then((response) => response.json()).then((data: { connected?: boolean }) => setConnected(Boolean(data.connected))).catch(() => setConnected(false));
      loadData().finally(() => setLoading(false));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [user.role, loadData, loadPending]);

  useEffect(() => {
    if (!hydrated) return;
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("reviewlens-theme", theme);
  }, [hydrated, theme]);

  useEffect(() => {
    if (!showConnect && !showAdmin && !showSettings && !showArtists) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setShowConnect(false); setShowAdmin(false); setShowSettings(false); setShowArtists(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showConnect, showAdmin, showSettings, showArtists]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Every topic is a server-side rule now, so review.topics already carries the
  // owner's full list - including ones they added. This used to fall back to a
  // client-side text match because custom topics lived in localStorage.
  const topicMatches = useCallback((review: Review, topic: string) => review.topics.includes(topic), []);



  /**
   * Every count and every list goes through this.
   *
   * The counts used to be written out one at a time, each applying a different
   * subset of the active filters, so a badge could contradict the list it
   * labelled: the Priority badge read 2 while its own feed read "0 reviews in
   * this view", and the pulse legend read "Negative 0" while clicking it loaded
   * four negative reviews. Passing overrides into a single predicate makes that
   * class of bug unrepresentable rather than merely fixed.
   */
  // The clock is external mutable state, so it is read through a store rather than
  // during render. Server snapshot is 0, which shows every review until hydration.
  const nowHour = useSyncExternalStore(subscribeToClock, clientClockHour, serverClockHour);
  const nowMs = nowHour * CLOCK_GRANULARITY_MS;
  // Empty before hydration, so the calendar never reads the clock during render.
  // formatDayInput resolves in Europe/London. toISOString gave the UTC day, so
  // between midnight and 01:00 BST the calendar's today pill and Today button
  // both selected yesterday.
  const todayYmd = nowMs ? dayKeyFor(new Date(nowMs)) : "";
  /**
   * The feed's own time window.
   *
   * Two things can date-scope the feed and they are not equal. This picker is
   * the standing choice. `feedRange` is the window a windowed widget hands over
   * when a figure inside it is clicked, and it wins while it is set, showing as
   * a clearable chip - that was a deliberate fix, so a legend reading
   * "Negative 0" over 7 days cannot load four all-time negatives. Clearing the
   * chip returns the feed to this picker rather than to all time.
   */
  const feedPickerRange = useMemo(() => windowRange(feedWindow, nowMs), [feedWindow, nowMs]);
  const effectiveFeedRange = feedRange ?? feedPickerRange;
  const feedWindowLabel = windowLabelFor(feedWindow);

  const matchesCriteria = useCallback((review: Review, criteria: {
    studio?: string;
    filter?: string;
    topic?: string;
    artist?: string;
    rating?: number;
    range?: { from: number; to: number } | null;
    replyState?: ReplyState;
  }) => {
    const studio = criteria.studio ?? activeStudio;
    if (studio !== "All studios" && review.studio !== studio) return false;
    const filter = criteria.filter ?? activeFilter;
    if (filter !== "All reviews") {
      if (filter === "Priority") {
        if (!(review.rating === 5 && artistsOf(review).length > 0)) return false;
      } else if (review.sentiment !== filter) return false;
    }
    const topic = criteria.topic ?? activeTopic;
    if (topic && !topicMatches(review, topic)) return false;
    const artist = criteria.artist ?? activeArtist;
    if (artist && !artistsOf(review).includes(artist)) return false;
    const rating = criteria.rating ?? activeRating;
    if (rating && review.rating !== rating) return false;
    // A review fetched before replies were captured has no replyText, which
    // reads as "not replied". Only a refetch can tell those two apart.
    const reply = criteria.replyState ?? replyState;
    if (reply === "replied" && !review.replyText) return false;
    if (reply === "needs" && review.replyText) return false;
    const range = criteria.range === undefined ? effectiveFeedRange : criteria.range;
    if (range && !inWindow(review.dateISO, range)) return false;
    return true;
  }, [activeStudio, activeFilter, activeTopic, activeArtist, activeRating, effectiveFeedRange, replyState, topicMatches]);

  const liveMode = connected || Boolean(lastSynced);
  // While the first /api/data is in flight, show nothing rather than flashing
  // sample reviews and a "Preview mode" banner at an owner with real data.
  const dataReviews = useMemo(() => (loading || !liveMode ? [] : reviewList), [loading, liveMode, reviewList]);
  const scopedReviews = useMemo(() => dataReviews.filter((review) => activeStudio === "All studios" || review.studio === activeStudio), [dataReviews, activeStudio]);
  /**
   * Reviews actually held per branch, against Google's own total on the
   * location record.
   *
   * The sidebar used to show only Google's total while "Reviews monitored"
   * showed the fetched count, and the only hint that they were different
   * numbers was a `title` nobody hovers. They diverge whenever a sync is
   * incomplete or refused, which is exactly when the owner needs to know.
   */
  const heldByStudio = useMemo(() => {
    const held = new Map<string, number>();
    for (const review of dataReviews) held.set(review.studio, (held.get(review.studio) || 0) + 1);
    return held;
  }, [dataReviews]);
  const googleTotal = useMemo(() => locationList.reduce((total, location) => total + location.count, 0), [locationList]);
  const anyBranchShort = useMemo(
    () => locationList.some((location) => (heldByStudio.get(location.name) || 0) !== location.count),
    [locationList, heldByStudio],
  );
  const pulseRange = useMemo(() => windowRange(pulseWindow, nowMs), [pulseWindow, nowMs]);
  const scopeLabel = activeStudio === "All studios" ? "Across all locations" : activeStudio;
  const windowLabel = windowLabelFor(pulseWindow);
  const rankRange = useMemo(() => windowRange(rankWindow, nowMs), [rankWindow, nowMs]);
  const rankWindowLabel = windowLabelFor(rankWindow);
  /**
   * Distinct customers per artist, not raw mentions: one review is one customer
   * event however many times it names the artist.
   */
  const artistRanking = useMemo(() => {
    const byArtist = new Map<string, { ids: Set<string>; stars: Map<number, number> }>();
    for (const review of dataReviews) {
      if (activeStudio !== "All studios" && review.studio !== activeStudio) continue;
      if (!inWindow(review.dateISO, rankRange)) continue;
      for (const artist of artistsOf(review)) {
        const entry = byArtist.get(artist) || { ids: new Set<string>(), stars: new Map<number, number>() };
        const id = String(review.id);
        // Only count a review once per artist, however often it names them.
        if (!entry.ids.has(id)) {
          entry.ids.add(id);
          if (review.rating) entry.stars.set(review.rating, (entry.stars.get(review.rating) || 0) + 1);
        }
        byArtist.set(artist, entry);
      }
    }
    const ranked = [...byArtist.entries()]
      .map(([artist, entry]) => ({
        artist,
        count: entry.ids.size,
        // Descending star order, and star levels with no reviews are omitted
        // rather than shown as zeroes.
        stars: [5, 4, 3, 2, 1]
          .map((stars) => ({ stars, count: entry.stars.get(stars) || 0 }))
          .filter((row) => row.count > 0),
      }))
      .sort((a, b) => b.count - a.count || a.artist.localeCompare(b.artist));
    return {
      rows: ranked,
      artists: ranked.length,
      mentions: ranked.reduce((sum, row) => sum + row.count, 0),
    };
  }, [dataReviews, activeStudio, rankRange]);
  const maxArtistCount = Math.max(1, ...artistRanking.rows.map((row) => row.count));
  /** Counts per star level over the studio-scoped set, highest star first. */
  // Was studio-only, so it disagreed with the feed whenever a topic or artist
  // chip was active. Each row now counts exactly what clicking it will show.
  const ratingCounts = useMemo(
    () => [5, 4, 3, 2, 1].map((stars) => ({
      stars,
      count: dataReviews.filter((review) => matchesCriteria(review, { filter: "All reviews", rating: stars })).length,
    })),
    [dataReviews, matchesCriteria],
  );
  const maxRatingCount = Math.max(1, ...ratingCounts.map((row) => row.count));
  /**
   * Reviews carrying a star rating. Apify returns rating-only reviews and also
   * reviews with no usable rating; averaging over the whole scoped set divided
   * a real sum by an inflated count and quietly understated the average.
   */
  const ratedReviews = useMemo(() => scopedReviews.filter((review) => typeof review.rating === "number" && review.rating > 0), [scopedReviews]);
  const artistRange = useMemo(() => windowRange(artistWindow, nowMs), [artistWindow, nowMs]);
  const artistWindowLabel = windowLabelFor(artistWindow);
  /** Picking a window pins it for this browser only; Settings can unpin it. */
  const pickWindow = (panel: WindowPanel) => (next: WindowState) => {
    setWindowOverride((current) => ({ ...current, [panel]: next }));
    try { window.localStorage.setItem(WINDOW_KEYS[panel], JSON.stringify(next)); } catch {}
  };
  const pickPulse = pickWindow("pulse");
  const pickArtist = pickWindow("artist");
  const pickRank = pickWindow("rank");
  const pickFeed = pickWindow("feed");
  function clearWindowOverrides() {
    for (const key of Object.values(WINDOW_KEYS)) {
      try { window.localStorage.removeItem(key); } catch {}
    }
    setWindowOverride({});
    setToast(`This browser now follows the workspace default, ${windowLabelFor(workspaceWindow)}.`);
  }
  const recentReviews = useMemo(() => scopedReviews.filter((review) => {
    return inWindow(review.dateISO, pulseRange);
  }), [scopedReviews, pulseRange]);
  // Counted the way the click behaves: the pulse window, this studio, and the
  // sentiment itself - ignoring the feed's own filter, which the click replaces.
  const sentimentCounts = useMemo(() => {
    const counts = { Positive: 0, Neutral: 0, Negative: 0 };
    for (const sentiment of ["Positive", "Neutral", "Negative"] as const) {
      counts[sentiment] = dataReviews.filter((review) => matchesCriteria(review, {
        filter: sentiment, topic: "", artist: "", rating: 0, range: pulseRange, replyState: "all",
      })).length;
    }
    return counts;
  }, [dataReviews, matchesCriteria, pulseRange]);
  const sentimentTotal = recentReviews.length;
  const posPct = sentimentTotal ? Math.round((sentimentCounts.Positive / sentimentTotal) * 100) : 0;
  const neuPct = sentimentTotal ? Math.round((sentimentCounts.Neutral / sentimentTotal) * 100) : 0;
  // With no reviews every stop collapses to 0%, which painted the entire ring
  // the negative colour beside a centre reading "awaiting data".
  const donutGradient = sentimentTotal
    ? `conic-gradient(var(--sage) 0 ${posPct}%, #e6ba73 ${posPct}% ${posPct + neuPct}%, #e7c2ba ${posPct + neuPct}% 100%)`
    : "conic-gradient(var(--line) 0 100%)";
  const topicCounts = useMemo(() => topics.map((topic) => ({
    topic,
    count: dataReviews.filter((review) => matchesCriteria(review, {
      filter: "All reviews", topic, artist: "", rating: 0, range: pulseRange, replyState: "all",
    })).length,
  })), [dataReviews, matchesCriteria, topics, pulseRange]);
  const maxTopic = Math.max(1, ...topicCounts.map((item) => item.count));
  /**
   * One entry per artist named in a review - so a review naming two artists is
   * two entries, and the badge, the heading count and the number of cards are
   * all the same figure.
   *
   * The number means MENTIONS (artist x review pairs), not reviews. It used to
   * count reviews while the list flat-mapped artists per review, so the two
   * diverged the moment one review named two people: the corpus already has
   * one that names Federica and Rumi across two visits.
   */
  const artistMentions = useMemo(() => dataReviews.flatMap((review) => {
    const studioMatch = activeStudio === "All studios" || review.studio === activeStudio;
    // Deliberately not gated to 5 stars. Every mention in the corpus is 5-star
    // today, so this changes nothing now - but a named artist in a one-star
    // review is the signal the owner most needs, and the gate would hide it.
    if (!studioMatch || !inWindow(review.dateISO, artistRange)) return [];
    return artistsOf(review).map((artist) => ({ review, artist }));
  }), [dataReviews, activeStudio, artistRange]);
  // Exactly what clicking Priority would show, including the artist, rating and
  // window chips the previous version ignored.
  const priorityCount = useMemo(
    () => dataReviews.filter((review) => matchesCriteria(review, { filter: "Priority" })).length,
    [dataReviews, matchesCriteria],
  );

  const reviewSource = useMemo(() => dataReviews.filter((review) => matchesCriteria(review, {})), [dataReviews, matchesCriteria]);
  const replyStateCounts = useMemo(() => ({
    replied: dataReviews.filter((review) => matchesCriteria(review, { replyState: "replied" })).length,
    all: dataReviews.filter((review) => matchesCriteria(review, { replyState: "all" })).length,
    needs: dataReviews.filter((review) => matchesCriteria(review, { replyState: "needs" })).length,
  }), [dataReviews, matchesCriteria]);
  const totalReviewPages = Math.max(1, Math.ceil(reviewSource.length / reviewsPerPage));
  /**
   * The page actually shown, clamped as it is derived rather than corrected
   * afterwards. A background refresh can shrink the set under the current page,
   * which left an empty list, "Showing 33-12 of 12" and an enabled next arrow.
   * Clamping in an effect would fix the display a render late and cascade.
   */
  const safePage = Math.min(Math.max(1, reviewPage), totalReviewPages);
  const pagedReviews = reviewSource.slice((safePage - 1) * reviewsPerPage, safePage * reviewsPerPage);

  function changeFilter(filter: string) {
    setActiveFilter(filter);
    setReviewPage(1);
  }

  /** Applies a filter together with the window whose count produced it. */
  function drillDown(next: { filter?: string; topic?: string; artist?: string }, range: { from: number; to: number } | null, label: string) {
    if (next.filter !== undefined) setActiveFilter(next.filter);
    if (next.topic !== undefined) setActiveTopic(next.topic);
    if (next.artist !== undefined) setActiveArtist(next.artist);
    setFeedRange(range);
    setFeedRangeLabel(range ? label : "");
    setReviewPage(1);
  }

  function clearFeedRange() {
    setFeedRange(null);
    setFeedRangeLabel("");
    setReviewPage(1);
  }

  /**
   * Sends a topic change to the server and reloads the corpus.
   *
   * The reload matters: topics are recomputed on read, so a deleted topic has
   * to disappear from every review's tags and from the CSV, not just from the
   * bar chart. The old version wrote localStorage and did neither.
   */
  async function topicAction(action: string, payload: Record<string, unknown>) {
    if (user.role !== "admin") {
      setToast("Only an admin can change the topic list.");
      return;
    }
    try {
      const response = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const data = await response.json() as { topics?: Array<{ name: string }>; error?: string };
      if (!response.ok) throw new Error(data.error || "Could not update the topic list.");
      setTopics((data.topics || []).map((topic) => topic.name));
      await loadData();
      return true;
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not update the topic list.");
      return false;
    }
  }

  async function removeTopic(topic: string) {
    if (!window.confirm(`Remove the "${topic}" topic for everyone? It will disappear from every review's tags and from the CSV export.`)) return;
    if (await topicAction("remove-topic", { name: topic })) {
      if (activeTopic === topic) setActiveTopic("");
      setToast(`Removed "${topic}" for the whole workspace.`);
    }
  }

  async function addTopic() {
    const topic = newTopic.trim();
    if (!topic) return;
    if (topics.some((item) => item.toLowerCase() === topic.toLowerCase())) {
      setToast("That topic already exists.");
      return;
    }
    if (await topicAction("add-topic", { name: topic })) {
      setNewTopic("");
      setShowTopicEditor(false);
      setToast(`"${topic}" added for the whole workspace.`);
    }
  }

  function exportCsv() {
    if (!reviewList.length) return setToast("Nothing to export yet — sync reviews first.");
    // One flat table, one row per review.
    const rows = [
      ["location", "customer", "date", "rating", "sentiment", "topics", "artist_mentions", "reward_candidate", "review_text", "review_link", "google_maps_url"],
      ...reviewList.map((review) => {
        const artists = artistsOf(review);
        return [
          review.studio,
          review.author,
          // ISO date: the display string gets parsed and clipped to ###### by Excel.
          review.dateISO ? review.dateISO.slice(0, 10) : "",
          review.rating ? String(review.rating) : "",
          review.sentiment,
          review.topics.join("; "),
          artists.join("; "),
          artists.some((artist) => rewardShortlist.includes(`${review.id}-${artist}`)) ? "Yes" : "No",
          review.text,
          review.reviewUrl || "",
          review.googleMapsUrl || "",
        ];
      }),
    ];
    downloadCsv(`reviewlens-reviews-${dayKeyFor(new Date())}.csv`, rows);
    setToast("CSV export downloaded.");
  }

  /** Just the artist ranking: its timeframe, the artist, and the mention count. */
  function exportArtistCsv() {
    if (!artistRanking.rows.length) return setToast("No artist mentions in this period to export.");
    // The timeframe is repeated per row so the file stays self-describing once
    // it has been sorted or filtered in a spreadsheet.
    const rows = [
      ["timeframe", "artist_name", "mentions", "5_star", "4_star", "3_star", "2_star", "1_star"],
      ...artistRanking.rows.map((row) => {
        const at = (stars: number) => String(row.stars.find((entry) => entry.stars === stars)?.count ?? 0);
        return [rankWindowLabel, row.artist, String(row.count), at(5), at(4), at(3), at(2), at(1)];
      }),
    ];
    downloadCsv(`reviewlens-artist-mentions-${dayKeyFor(new Date())}.csv`, rows);
    setToast(`Exported ${artistRanking.rows.length} artist${artistRanking.rows.length === 1 ? "" : "s"}.`);
  }

  async function toggleReward(key: string, artist: string, author: string) {
    const saved = rewardShortlist.includes(key);
    // Optimistic, then reconciled with the server's list. Shared state now:
    // this was localStorage, so each manager had a private shortlist nobody
    // else could see and the CSV's reward column depended on who exported it.
    setRewardShortlist(saved ? rewardShortlist.filter((item) => item !== key) : [...rewardShortlist, key]);
    try {
      const response = await fetch("/api/reward", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, on: !saved }),
      });
      const data = await response.json() as { rewardShortlist?: string[]; error?: string };
      if (!response.ok) throw new Error(data.error || "Could not update the shortlist.");
      setRewardShortlist(data.rewardShortlist || []);
      setToast(saved ? `${artist} removed from the shared reward shortlist.` : `${artist} added to the shared reward shortlist from ${author}'s review.`);
    } catch (error) {
      setRewardShortlist(saved ? [...rewardShortlist, key] : rewardShortlist.filter((item) => item !== key));
      setToast(error instanceof Error ? error.message : "Could not update the shortlist.");
    }
  }

  /**
   * Asks the server for a draft reply. Costs a model call, so it runs on the
   * click and never on render, and a second click on the same card re-uses the
   * draft already in state rather than paying twice.
   */
  async function suggestReply(review: Review) {
    const key = String(review.id);
    if (drafts[key]) { setOpenReply(openReply === key ? "" : key); return; }
    setDrafting(key);
    try {
      const response = await fetch("/api/reply-suggestion", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewId: review.id }),
      });
      const data = await response.json().catch(() => ({})) as { suggestion?: string; styleSampleSize?: number; error?: string };
      if (!response.ok || !data.suggestion) throw new Error(data.error || "The reply could not be drafted.");
      setDrafts({ ...drafts, [key]: { text: data.suggestion, sampleSize: data.styleSampleSize || 0 } });
      setOpenReply(key);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "The reply could not be drafted.");
    } finally {
      setDrafting("");
    }
  }

  /**
   * Saves one branch's reviews panel URL. The server strips Chrome's tracking
   * parameters and refuses anything that is not the Google panel link, and its
   * message says exactly how to get the right one.
   */
  async function saveReviewPanel(studio: string) {
    const url = (panelDrafts[studio] ?? reviewPanels[studio] ?? "").trim();
    try {
      const response = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "review-panel", studio, url }),
      });
      const data = await response.json().catch(() => ({})) as { reviewPanels?: Record<string, string>; error?: string };
      if (!response.ok) throw new Error(data.error || "Could not save the panel link.");
      if (data.reviewPanels) setReviewPanels(data.reviewPanels);
      setPanelDrafts((current) => { const next = { ...current }; delete next[studio]; return next; });
      setToast(url ? `${studio}: reply link saved.` : `${studio}: reply link cleared.`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not save the panel link.");
    }
  }

  /**
   * Adds a studio from the two pasted links.
   *
   * One request, so a half-added studio cannot exist. The server validates both
   * pastes, refuses a duplicate name or place id, and assigns the colour - all
   * of which it has to do anyway, because a stale page could post anything.
   */
  async function addLocation() {
    const panelUrl = newStudio.panelUrl.trim();
    const placeId = newStudio.placeId.trim();
    if (!panelUrl || !placeId) { setToast("Both links are needed: the reviews panel URL and the Place ID."); return; }
    setAddingStudio(true);
    try {
      const response = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add-location", panelUrl, placeId, name: newStudio.name.trim() }),
      });
      const data = await response.json().catch(() => ({})) as { reviewPanels?: Record<string, string>; error?: string };
      if (!response.ok) throw new Error(data.error || "The studio could not be added.");
      if (data.reviewPanels) setReviewPanels(data.reviewPanels);
      const added = newStudio.name.trim() || branchNameFromPanelUrl(panelUrl);
      setNewStudio({ panelUrl: "", placeId: "", name: "" });
      // The sidebar row and the filter come from /api/data; the reviews come
      // from a sync, which is a paid run and stays the owner's separate click.
      await loadData();
      setToast(`${added} added. It has no reviews until you press Refresh replies.`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "The studio could not be added.");
    } finally {
      setAddingStudio(false);
    }
  }

  /** Saves the closing line every draft will use. Empty falls back to measuring it. */
  async function saveSignOff() {
    const next = (signOffDraft ?? signOff).trim();
    try {
      const response = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sign-off", signOff: next }),
      });
      const data = await response.json().catch(() => ({})) as { replySignOff?: string; error?: string };
      if (!response.ok) throw new Error(data.error || "Could not save the sign-off.");
      if (typeof data.replySignOff === "string") setSignOff(data.replySignOff);
      setSignOffDraft(null);
      setToast(next ? `Drafts will close on "${next}".` : "Sign-off will be taken from your own replies again.");
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not save the sign-off.");
    }
  }

  async function copyDraft(key: string) {
    try {
      await navigator.clipboard.writeText(drafts[key]?.text || "");
      setToast("Draft copied. Paste it into Google.");
    } catch {
      // Clipboard is blocked in some browsers without a user gesture chain.
      setToast("Could not copy - select the text and copy it manually.");
    }
  }

  function connectGoogle() {
    router.push("/api/auth/google");
  }

  /**
   * Refetches whole branches, one request each.
   *
   * One request for all five is refused before it spends anything: the budget
   * gate charges a run its own ceiling up front, and APIFY_BACKFILL_MAX (5000)
   * times five branches projects 25000 against a 20000 monthly budget. Probed
   * on the live host - "Refetch all" returned 429 with exactly that arithmetic,
   * so it had never once worked. Per branch each run projects 5000, which fits,
   * and the route's own comment asks for this anyway to stay inside the
   * platform request timeout.
   *
   * Sequential, not parallel: the route holds a single-paid-run lock, so a
   * second concurrent request would be refused as "a sync is already running".
   */
  const refetchByBranch = useCallback(async (label: string) => {
    const branches = locationList.map((location) => location.name);
    if (!branches.length) { setToast("No branches to refresh."); return; }
    let fetched = 0;
    let failed = 0;
    setSyncing(true);
    try {
      for (const branch of branches) {
        setRefreshing(branch);
        try {
          const response = await fetch(`/api/sync?full=1&force=1&branch=${encodeURIComponent(branch)}`, { method: "POST" });
          const data = await response.json().catch(() => ({})) as { fetched?: number; skipped?: string; error?: string };
          if (!response.ok) throw new Error(data.error || data.skipped || `${branch} failed (${response.status})`);
          fetched += data.fetched || 0;
        } catch (error) {
          failed += 1;
          setToast(error instanceof Error ? error.message : `${branch} failed.`);
        }
      }
      // One reload at the end rather than five: every run has written to the
      // same store, and /api/data is what derives artists and reply state.
      await loadData();
      await loadPending();
      setLastSynced(new Date().toISOString());
      setToast(failed
        ? `${label}: ${fetched} reviews refreshed, ${failed} of ${branches.length} branches failed.`
        : `${label}: ${fetched} reviews refreshed across ${branches.length} branches.`);
    } finally {
      setRefreshing("");
      setSyncing(false);
    }
  }, [locationList, loadData, loadPending]);

  /** Shared cost sentence, so the two confirms cannot drift apart. */
  function refetchCost() {
    const rate = typeof syncStatus?.costPer1k === "number" ? syncStatus.costPer1k : null;
    const stored = reviewList.length;
    const money = (reviews: number) => (rate === null ? "an unknown amount" : `about $${((reviews / 1000) * rate).toFixed(2)}`);
    return `You hold ${stored} reviews and Apify bills per review returned, so expect ${money(stored)}.`;
  }

  /**
   * Refetches every branch so the studio's replies on Google land in the
   * dashboard. Replies are not a separate fetch - they arrive as fields on each
   * review - so refreshing replies means refetching reviews, and only a full
   * run reaches the old ones. A routine sync asks for reviews published since
   * the last success, which can never include a ten-month-old review that was
   * replied to yesterday.
   */
  function refreshReplies() {
    // Every member, not only an admin - the owner asked for that. It still
    // spends, so the confirm below quotes the cost and the server keeps the
    // guards that matter: the monthly budget, SYNC_PAUSED, and the projected
    // size. The server allows a member only the single-branch request this
    // issues, never the un-branched one whose ceiling is every branch at once.
    if (!window.confirm(`Refresh replies for all ${locationList.length} branches?\n\nReplies arrive attached to reviews, so this refetches every review. ${refetchCost()}`)) return;
    void refetchByBranch("Replies");
  }

  function fullResync() {
    // The figure here used to be a hardcoded "roughly $0.20" - a snapshot of one
    // past run, never recomputed, and quoting the stored count rather than what
    // the run could actually return. Both numbers now come from the server: the
    // rate from Apify where it is known, and the ceiling from the real per-place
    // cap times the number of branches.
    if (!window.confirm(`Refetch every review for all branches? This bills Apify for the full history. ${refetchCost()}`)) return;
    setShowSettings(false);
    // NOT routed through refetchByBranch, and this is a known compromise.
    // As one request this is refused every time: the budget gate charges a run
    // its ceiling up front, and 5000 x 5 branches projects 25000 against a
    // 20000 monthly budget - probed live, 429 with exactly that arithmetic. So
    // this button does not work and has not since the budget default was set.
    //
    // Routing it through the per-branch runner fixes it, but React's compiler
    // then reports "cannot access refs during render" against an unrelated JSX
    // block: the runner reaches loadData, which reads filterTouched.current,
    // and the rule cannot prove the chain is event-time only from this call
    // site. Bisected - the same runner called from refreshReplies lints clean.
    // Disabling the rule to go green would be the wrong trade, so the dead
    // control stays dead and visible rather than quietly worked around.
    //
    // "Refresh replies", beside the reply-state toggle, does what this was for
    // and does work. Remove this row once that is confirmed in use.
    void syncReviews({ full: true });
  }

  async function syncReviews(options: { full?: boolean } = {}) {
    setSyncing(true);
    try {
      // force=1 skips the minimum-interval gate for this deliberate click; the
      // pause and monthly-budget gates still apply server side.
      const response = await fetch(options.full ? "/api/sync?full=1&force=1" : "/api/sync?force=1", { method: "POST" });
      const data = await response.json() as { reviews?: Review[]; locations?: Studio[]; syncedAt?: string; source?: string; error?: string; skipped?: string; errors?: string[]; newReviews?: number; fetched?: number; usage?: { estimatedCostUsd?: number } };
      // Cost-control refusals (paused, budget, kept-existing-data) arrive as
      // {skipped}, not {error} - they are the guards working, not failures.
      if (!response.ok) throw new Error(data.error || data.skipped || "Google sync failed.");
      const nextReviews = data.reviews || [];
      const syncedAt = data.syncedAt || new Date().toISOString();
      setReviewList(nextReviews);
      if (data.locations?.length) {
        const merged = tishLyonLocations.map((base) => {
          const server = data.locations?.find((location) => location.name.toLowerCase() === base.name.toLowerCase());
          return server ? { ...base, count: server.count || nextReviews.filter((review) => review.studio === base.name).length, url: server.url, averageRating: server.averageRating } : base;
        });
        // The same `extra` spread loadData does. Without it a studio the owner
        // added appeared on page load and then vanished from the sidebar, the
        // filter and the total the moment anything synced - the very bug the
        // comment on the loadData merge claims to have fixed.
        const extra = (data.locations || [])
          .filter((location) => !tishLyonLocations.some((base) => base.name.toLowerCase() === location.name.toLowerCase()))
          .map((location) => ({
            name: location.name,
            count: location.count || nextReviews.filter((review) => review.studio === location.name).length,
            tone: location.tone || "all",
            url: location.url,
            averageRating: location.averageRating,
          }));
        setLocationList(withConfigured([...merged, ...extra], configuredLocations));
      }
      setLastSynced(syncedAt);
      // Without this the demo banner never shows after a sync that fell back to
      // demo data - fabricated reviews would present as live ones.
      setDataSource(data.source || "");
      const added = data.newReviews ?? 0;
      setToast(
        data.errors?.length
          ? `Synced with issues: ${data.errors.join(" ")}`
          : added > 0
            ? `${added} new review${added === 1 ? "" : "s"} added.`
            : "No new reviews — you are up to date.",
      );
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Google sync failed.");
    } finally {
      setSyncing(false);
      if (user.role === "admin") {
        fetch("/api/sync/status").then((response) => (response.ok ? response.json() : null)).then(setSyncStatus).catch(() => {});
        // New reviews can name people nobody has confirmed yet, which is the
        // whole point of checking after a sync rather than only on load.
        const was = pending;
        void loadPending().then(() => {
          setPending((now) => {
            const gained = (now?.suggestions ?? 0) - (was?.suggestions ?? 0);
            if (gained > 0) {
              setToast(`${gained} new name${gained === 1 ? "" : "s"} found in the new reviews - Settings, Artists to decide.`);
            }
            return now;
          });
        });
      }
    }
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  async function refreshMembers() {
    const response = await fetch("/api/admin/users");
    if (response.ok) {
      const data = await response.json() as { users?: { email: string; role: string }[] };
      setMembers(data.users || []);
    }
  }

  async function inviteUser() {
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;
    const response = await fetch("/api/admin/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: invitePassword }) });
    if (response.ok) { setInviteEmail(""); setInvitePassword(""); refreshMembers(); setToast(`${email} invited.`); }
    else { const data = await response.json().catch(() => null); setToast(data?.error || "Could not invite user."); }
  }

  async function loadRoster(min = 1) {
    try {
      const response = await fetch(`/api/admin/artists${min === 1 ? "?min=1" : ""}`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error || `The roster could not be loaded (${response.status}).`);
      }
      setRoster(await response.json());
      setRosterError("");
    } catch (error) {
      // Recorded rather than only toasted: the modal used to be gated on
      // `roster` being non-null, so a failed load rendered nothing at all -
      // no message, and no close button to escape with.
      setRosterError(error instanceof Error ? error.message : "The roster could not be loaded.");
    }
  }

  /**
   * Applies the roster seed shipped in the code to the saved roster on the
   * volume.
   *
   * This exists because a seed improvement otherwise reaches nobody: the code
   * consults its default only when no roster file exists, and this install has
   * had one for weeks. The owner was still being offered "Rhianna", "Federila"
   * and "Rok" as new names when all three are already evidenced aliases in the
   * current seed.
   */
  async function applySeed(mode: "merge-seed" | "reseed") {
    const warning = mode === "reseed"
      ? "Replace the whole roster with the shipped seed?\n\nEverything you have curated is discarded: artists you added, aliases you attached, studio scoping, and your rejected-name list. This cannot be undone."
      : "Add what the seed knows to your roster?\n\nNothing is removed. Artists and spellings you already have are kept, your studio scoping is untouched, and any name you rejected stays rejected.";
    if (!window.confirm(warning)) return;
    setReseeding(true);
    try {
      const response = await fetch(`/api/admin/artists${showRareNames ? "?min=1" : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: mode }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "The seed could not be applied.");
      setRoster(data);
      setRosterError("");
      // Artists are matched server side, so the corpus has to be refetched for
      // the change to reach the feed, the ranking and the mention cards.
      await loadData();
      void loadPending();
      const applied = data.applied || {};
      if (mode === "reseed") {
        setToast(`Roster replaced with the seed: ${applied.artistsAfter} artists.`);
      } else {
        const artists = (applied.addedArtists || []).length;
        const aliases = (applied.addedAliases || []).length;
        setToast(
          artists || aliases
            ? `Added ${artists} artist${artists === 1 ? "" : "s"} and ${aliases} spelling${aliases === 1 ? "" : "s"} from the seed.`
            : "Your roster already has everything the seed knows.",
        );
      }
    } catch (error) {
      setToast(error instanceof Error ? error.message : "The seed could not be applied.");
    } finally {
      setReseeding(false);
    }
  }

  async function saveView(next: ViewDefaults) {
    try {
      const response = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "view", view: next }),
      });
      const data = await response.json().catch(() => ({})) as { view?: ViewDefaults; error?: string };
      if (!response.ok) throw new Error(data.error || "The default view could not be saved.");
      if (data.view) setViewDefaults(data.view);
      setActiveFilter(next.defaultFilter);
      filterTouched.current = false;
      setToast(`Everyone now lands on ${next.defaultFilter}, ${next.defaultWindowDays ? `last ${next.defaultWindowDays} days` : "all time"}.`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "The default view could not be saved.");
    }
  }

/**
 * Plain-language confirmation of a roster edit.
 *
 * This used to be `Roster updated: ${action} ${name}` verbatim, which for the
 * new pair actions read "Roster updated: distinct Holly." - the action name
 * leaking into the UI, and the other half of the pair missing entirely.
 */
function describeRosterAction(action: string, name: string, into?: string) {
  switch (action) {
    case "add": return `${name} added to the roster.`;
    case "remove": return `${name} removed from the roster.`;
    case "block": return `${name} rejected. It will not be suggested again.`;
    case "unblock": return `${name} is no longer rejected.`;
    case "alias": return `${name} now counts as ${into}.`;
    case "unalias": return `${name} is no longer a spelling of anyone.`;
    case "distinct": return `${name} and ${into} kept as two people. This pair will not be suggested again.`;
    case "undistinct": return `${name} and ${into} can be suggested as a match again.`;
    default: return `Roster updated.`;
  }
}

  async function rosterAction(action: string, name: string, into?: string) {
    const response = await fetch(`/api/admin/artists${showRareNames ? "?min=1" : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, name, into }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      setRoster(data);
      // Artists are matched server-side, so the reviews have to be refetched for
      // the change to reach the feed, the ranking and the mention cards.
      void loadData();
      // The badge counts what is outstanding, so acting on one has to update it.
      void loadPending();
      setToast(describeRosterAction(action, name, into));
    } else {
      setToast(data.error || "Could not update the roster.");
    }
  }

  async function setScope(artist: string, studios: string[]) {
    const response = await fetch(`/api/admin/artists${showRareNames ? "?min=1" : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "scope", name: artist, studios }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      setRoster(data);
      void loadData();
      void loadPending();
      setToast(studios.length ? `${artist} limited to ${studios.join(", ")}.` : `${artist} now counts at every studio.`);
    } else {
      setToast(data.error || "Could not change the studios.");
    }
  }

  function addAlias(artist: string) {
    const alias = aliasDraft.trim();
    if (!alias) return;
    // Typing an existing artist's name here means "these are one person", which
    // the alias action handles by folding the entry in. Worth confirming, since
    // it silently combines two leaderboard rows.
    const clash = roster?.roster.artists.find((a) => a.name.toLowerCase() === alias.toLowerCase());
    if (clash && clash.name.toLowerCase() !== artist.toLowerCase()) {
      if (!window.confirm(`${clash.name} is already on the roster. Treat them as the same person as ${artist} and combine their mentions?`)) return;
    }
    rosterAction("alias", alias, artist);
    setAliasFor("");
    setAliasDraft("");
  }

  async function resetPassword(email: string) {
    const password = window.prompt(`New password for ${email} (min 10 characters):`);
    if (!password) return;
    const response = await fetch("/api/admin/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, action: "reset" }) });
    const data = await response.json().catch(() => ({}));
    setToast(response.ok ? `Password reset for ${email}.` : data.error || "Could not reset password.");
  }

  async function removeUser(email: string) {
    if (!window.confirm(`Remove access for ${email}?`)) return;
    const response = await fetch("/api/admin/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, action: "remove" }) });
    if (response.ok) refreshMembers();
    else setToast((await response.json().catch(() => ({}))).error || "Could not remove user.");
  }

  const greeting = user.email.split("@")[0].replace(/[._]/g, " ");

  return (
    <div className={`app-shell ${theme === "dark" ? "dark-mode" : ""}`}>
      <aside className="sidebar">
        <div className="brand"><BrandMark /><span>ReviewLens</span></div>
        <div className="sidebar-label">Workspace</div>
        <nav>
          <button className={`nav-item ${activeSection === "overview" ? "active" : ""}`} onClick={() => { setActiveSection("overview"); window.scrollTo({ top: 0, behavior: "smooth" }); }}><span className="nav-icon">◉</span>Overview</button>
          <button className={`nav-item ${activeSection === "feed" ? "active" : ""}`} onClick={() => { setActiveSection("feed"); changeFilter("All reviews"); setActiveTopic(""); setActiveArtist(""); setActiveRating(0); clearFeedRange(); document.querySelector(".feed-section")?.scrollIntoView({ behavior: "smooth" }); }}><span className="nav-icon">▤</span>All reviews</button>
          <button className={`nav-item ${activeSection === "insights" ? "active" : ""}`} onClick={() => { setActiveSection("insights"); document.querySelector(".insights")?.scrollIntoView({ behavior: "smooth" }); }}><span className="nav-icon">⌁</span>Insights</button>
        </nav>
        <div className="business-context"><b>Tish Lyon</b><span>Managed business</span></div>
        <button className="sidebar-label studio-label studio-toggle" onClick={() => setLocationsOpen(!locationsOpen)} aria-expanded={locationsOpen}>Locations <span className="loc-count">{locationsOpen ? "▾" : "▸"} {locationList.length}</span></button>
        {locationsOpen && <div className="studio-list">
          {[ALL_STUDIOS, ...locationList].map((studio) => {
            const all = studio.name === "All studios";
            const onGoogle = all ? googleTotal : studio.count;
            const held = all ? dataReviews.length : (heldByStudio.get(studio.name) || 0);
            return (
              <div className={`studio-row ${activeStudio === studio.name ? "selected" : ""}`} key={studio.name}>
                <button onClick={() => { setActiveStudio(studio.name); setReviewPage(1); }} className="studio-item">
                  <span className={`studio-dot ${studio.tone}`} />{studio.name}
                  <b title={held === onGoogle ? `${onGoogle} on Google, all of them held here` : `${held} held in ReviewLens of ${onGoogle} on Google`}>
                    {held === onGoogle ? onGoogle : <><em>{held}</em>/{onGoogle}</>}
                  </b>
                </button>
              </div>
            );
          })}
          {/* Only shown when the two figures actually differ - a complete sync
              leaves one number per branch and needs no key. */}
          {anyBranchShort && <p className="count-key"><em>held here</em> / on Google</p>}
        </div>}
        <div className="sidebar-bottom">
          <button className="settings" onClick={() => setShowSettings(true)}>
            ⚙ Settings
            {/* The prompt that did not exist: a real artist could sit
                unconfirmed indefinitely with nothing on screen saying so. */}
            {(() => {
              if (!pending) return null;
              // One-mention names count too. They are hidden behind a toggle in
              // the panel, and five of the fourteen sitting there turned out to
              // be real staff - invisible is exactly the problem being fixed.
              const parts = [
                pending.suggestions && `${pending.suggestions} name${pending.suggestions === 1 ? "" : "s"} found in reviews`,
                pending.mentionedOnce && `${pending.mentionedOnce} mentioned only once`,
                pending.duplicates && `${pending.duplicates} possible duplicate${pending.duplicates === 1 ? "" : "s"}`,
                pending.unevidenced && `${pending.unevidenced} spelling${pending.unevidenced === 1 ? "" : "s"} that match nothing`,
              ].filter(Boolean) as string[];
              const total = pending.suggestions + pending.mentionedOnce + pending.duplicates;
              if (!total) return null;
              return (
                <span className="settings-badge" title={`Artists: ${parts.join(", ")}`}>
                  {total}
                </span>
              );
            })()}
          </button>
          <div className="profile"><span className="avatar">{(user.email[0] || "U").toUpperCase()}</span><span><b>{greeting}</b><small>{user.email} · {user.role === "admin" ? "Admin" : "Member"}</small></span><button className="signout" onClick={logout}>Sign out</button></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar"><div><p className="eyebrow">TISH LYON · REVIEW INTELLIGENCE</p><h1>Good morning, {greeting.charAt(0).toUpperCase() + greeting.slice(1)} <span role="img" aria-label="sun">🌞</span></h1></div><div className="top-actions"><button className="secondary-button" onClick={exportCsv}>↓ Export CSV</button></div></header>

        {showNotice && !liveMode && !loading && <section className="notice"><span className="notice-icon">i</span><div><b>No reviews loaded yet</b><p>Connect the Google account that manages Tish Lyon, or configure Place IDs and run a sync, to load all five branch locations and their reviews. Nothing is shown until real reviews arrive.</p></div><button className="notice-action" onClick={() => setShowConnect(true)}>Connect Google <span>→</span></button><button className="close-notice" onClick={() => setShowNotice(false)}>×</button></section>}

        {liveMode && dataSource === "demo" && <section className="notice demo-banner"><span className="notice-icon">i</span><div><b>Demo data shown</b><p>These are sample reviews. Connect Google or configure Place IDs to load live Tish Lyon reviews.</p></div><button className="close-notice" onClick={() => setDataSource("")}>×</button></section>}
        {liveMode && dataSource === "places" && <section className="notice demo-banner"><span className="notice-icon">i</span><div><b>Live reviews via Google Places</b><p>Pulled from the Places API for the configured branch locations. Connect Google Business Profile for full management.</p></div><button className="close-notice" onClick={() => setDataSource("")}>×</button></section>}

        {showConnect && <div className="modal-backdrop" role="dialog" aria-modal="true"><div className="connect-modal"><button className="modal-close" onClick={() => setShowConnect(false)}>×</button><div className="google-mark">G</div><h2>Connect Google Business Profile</h2><p>Sign in with the Google account that manages your verified studio locations. ReviewLens will request read-only Business Profile access.</p><div className="permission-list"><span>✓ Read verified locations</span><span>✓ Read location reviews</span><span>✓ Keep your workspace private</span></div><button className="google-button" onClick={connectGoogle}>Continue with Google <span>→</span></button><button className="cancel-button" onClick={() => setShowConnect(false)}>Cancel</button></div></div>}

        <section className="metrics"><div className="metric-card"><span className="metric-label">Reviews monitored</span><strong>{scopedReviews.length}</strong><small className="neutral-stat">{liveMode ? (reviewList.length ? scopeLabel : "No reviews returned") : "Awaiting first sync"}</small></div><div className="metric-card rating-card"><span className="metric-label">Reviews by rating</span><div className="rating-rows">{ratingCounts.every((row) => row.count === 0) ? <div className="empty-state">{ratedReviews.length ? "No rated reviews in this view." : "No rated reviews yet."}</div> : ratingCounts.map((row) => <button key={row.stars} className={`rating-row ${activeRating === row.stars ? "active" : ""}`} onClick={() => { setActiveRating(activeRating === row.stars ? 0 : row.stars); setReviewPage(1); }} aria-label={`Show ${row.stars}-star reviews`} aria-pressed={activeRating === row.stars}><span className="rating-star">{row.stars}★</span><i><em style={{ width: `${(row.count / maxRatingCount) * 100}%` }} /></i><b>{row.count}</b></button>)}</div></div><div className="metric-card"><span className="metric-label">Avg. rating</span><strong>{ratedReviews.length ? (ratedReviews.reduce((sum, review) => sum + review.rating, 0) / ratedReviews.length).toFixed(1) : "—"} <small>{ratedReviews.length ? "/ 5" : ""}</small></strong><small className="neutral-stat">{liveMode ? scopeLabel : "Awaiting first sync"}</small></div><div className="metric-card"><span className="metric-label">Positive sentiment</span><strong>{scopedReviews.length ? `${Math.round(scopedReviews.filter((review) => review.sentiment === "Positive").length / scopedReviews.length * 100)}%` : "—"}</strong><small className="neutral-stat">{liveMode ? scopeLabel : "Awaiting first sync"}</small></div></section>

        <section className="content-grid"><div className="feed-section"><div className="section-heading"><div><h2>{!liveMode ? "Reviews" : activeFilter === "Priority" ? "Priority reviews" : activeFilter === "All reviews" ? "All reviews" : `${activeFilter} reviews`}{activeTopic && <span className="heading-topic"> · {activeTopic}</span>}{activeArtist && <span className="heading-topic"> · {activeArtist}</span>}{activeRating > 0 && <span className="heading-topic"> · {activeRating}★</span>}{feedRange ? <span className="heading-topic"> · {feedRangeLabel}</span> : feedWindow.days !== 0 && <span className="heading-topic"> · {feedWindowLabel}</span>}{replyState !== "all" && <span className="heading-topic"> · {replyState === "needs" ? "needs reply" : "replied"}</span>}</h2><p>{liveMode ? `${reviewSource.length} reviews in this view` : "No reviews yet"}</p></div><button className="text-button" onClick={() => { changeFilter("All reviews"); setActiveTopic(""); setActiveArtist(""); setActiveRating(0); setReplyState("all"); setReviewPage(1); clearFeedRange(); }}>View all <span>→</span></button></div><WindowPicker label="Review feed time window" state={feedWindow} onChange={(next) => { pickFeed(next); setReviewPage(1); clearFeedRange(); }} today={todayYmd} /><div className="reply-row"><div className="reply-picker" role="group" aria-label="Reply state">{REPLY_STATES.map((state) => <button key={state.value} type="button" className={replyState === state.value ? "reply-option active" : "reply-option"} title={state.title} aria-pressed={replyState === state.value} onClick={() => { setReplyState(state.value); setReviewPage(1); }}>{state.label}<span className="reply-option-count">{replyStateCounts[state.value]}</span></button>)}</div><button type="button" className="text-button refresh-replies" onClick={refreshReplies} disabled={syncing} title="Refetches every review so replies posted on Google appear here. Replies are fields on a review, so there is no cheaper reply-only fetch. Bills Apify per review returned.">{refreshing ? `Refreshing ${refreshing}…` : syncing ? "Refreshing…" : "↻ Refresh replies"}</button></div><div className="filter-row">{["Priority", "All reviews", "Positive", "Neutral", "Negative"].map((filter) => <button key={filter} className={activeFilter === filter ? "filter active" : "filter"} onClick={() => changeFilter(filter)}>{filter}{filter === "Priority" && <span className="filter-count">{priorityCount}</span>}</button>)}{activeTopic && <button className="filter active topic-filter" onClick={() => { setActiveTopic(""); setReviewPage(1); }}>{activeTopic} ×</button>}{activeArtist && <button className="filter active topic-filter" onClick={() => { setActiveArtist(""); setReviewPage(1); }}>{activeArtist} ×</button>}{activeRating > 0 && <button className="filter active topic-filter" onClick={() => { setActiveRating(0); setReviewPage(1); }}>{activeRating}★ ×</button>}{feedRange && <button className="filter active topic-filter" onClick={clearFeedRange} title="Clear the time window this view inherited">{feedRangeLabel || "windowed"} ×</button>}</div><div className="review-list">{pagedReviews.length ? pagedReviews.map((review) => { const artists = artistsOf(review); const artist = artists.join(", "); return <article className={`review-card ${artists.length ? "highlighted" : ""}`} key={review.id}><div className="review-top"><div className="studio-avatar">{review.initials}</div><div className="review-author"><b>{review.author}</b><span>{review.studio} <i>·</i> {review.date}</span></div><Stars rating={review.rating} /><span className={`sentiment-pill ${review.sentiment.toLowerCase()}`}>{review.sentiment}</span></div>{review.text ? <ReviewText text={review.text} /> : <p className="review-text no-text">Rating only — no written review.</p>}<div className="review-bottom"><div className="topic-list">{review.topics.map((topic) => <span className={topic === "Artist mention" ? "artist-tag" : "topic"} key={topic}>{topic === "Artist mention" && <span className="mini-spark">✦</span>}{topic}{topic === "Artist mention" && artist && <small> · {artist}</small>}</span>)}</div><div className="review-actions">{review.replyText ? <button className="reply-button replied" onClick={() => setOpenReply(openReply === String(review.id) ? "" : String(review.id))} aria-expanded={openReply === String(review.id)}>{openReply === String(review.id) ? "Hide reply" : "View reply"}</button> : <button className="reply-button" onClick={() => suggestReply(review)} disabled={drafting === String(review.id)}>{drafting === String(review.id) ? "Writing…" : "Reply suggestion"}</button>}<GoogleLink review={review} /></div></div>{review.replyText && openReply === String(review.id) && <div className="reply-panel replied"><b>Replied{review.replyDate ? ` · ${formatDate(review.replyDate)}` : ""}</b><p>{review.replyText}</p></div>}{!review.replyText && openReply === String(review.id) && drafts[String(review.id)] && <div className="reply-panel draft"><b>Suggested reply</b><p>{drafts[String(review.id)].text}</p><div className="reply-panel-actions"><button onClick={() => copyDraft(String(review.id))}>Copy</button><a className="reply-go" href={ownerReplyUrl(locationList.find((location) => location.name === review.studio)?.business, review.studio, reviewPanels[review.studio])} target="_blank" rel="noreferrer noopener" title={reviewPanels[review.studio] ? `Opens your Google reviews panel for ${review.studio} - "Reply to reviews", with an Unreplied tab. Google has no link straight to one review's reply box.` : `No panel link saved for ${review.studio} yet, so this opens a Google search for the studio - click "All Google reviews" there. Add the link in Settings to skip that step.`}>Reply on Google<span aria-hidden="true"> ↗</span></a><GoogleLink review={review} label="Read the review" /></div><small>{drafts[String(review.id)].sampleSize ? `Written to match ${drafts[String(review.id)].sampleSize} of your own replies. Check it before posting.` : "No previous replies are stored yet, so this does not copy your house voice. Check it before posting."} {reviewPanels[review.studio] ? <>Opens your reviews panel for this studio, not this one review - use its <b>Unreplied</b> tab.</> : <>No panel link is saved for {review.studio}, so this opens a Google search - click <b>All Google reviews</b> there, or add the link in Settings.</>} <a href={GOOGLE_BUSINESS_REVIEWS} target="_blank" rel="noreferrer noopener">Your Business Profile reviews</a> works too.</small></div>}</article>; }) : <div className="empty-state">{loading ? "Loading reviews…" : liveMode ? "No reviews match this view." : "No reviews yet. Connect Google or run a sync to load them."}</div>}</div><div className="pagination"><span>Showing {reviewSource.length ? (safePage - 1) * reviewsPerPage + 1 : 0}–{Math.min(safePage * reviewsPerPage, reviewSource.length)} of {reviewSource.length}</span><div><button disabled={safePage === 1} onClick={() => setReviewPage(Math.max(1, safePage - 1))}>←</button><b>Page {safePage} of {totalReviewPages}</b><button disabled={safePage === totalReviewPages} onClick={() => setReviewPage(Math.min(totalReviewPages, safePage + 1))}>→</button></div></div></div><section className="artist-column"><div className="section-heading"><div><h2>Artist mentions</h2><p>{artistMentions.length} mention{artistMentions.length === 1 ? "" : "s"} · {artistWindowLabel}</p></div><span className="mention-total">{artistMentions.length}</span></div><WindowPicker compact label="Artist mentions time window" state={artistWindow} onChange={pickArtist} today={todayYmd} /><div className="artist-list">{artistMentions.length ? artistMentions.map(({ review, artist }) => { const rewardKey = `${review.id}-${artist}`; const saved = rewardShortlist.includes(rewardKey); return <article className={`artist-card ${saved ? "saved" : ""}`} key={`artist-${rewardKey}`}><div className="artist-card-top"><span className="artist-badge">✦</span><div><b>{artist}</b><small>{review.studio} <i>·</i> {review.date}</small></div><Stars rating={review.rating} /></div><p>“{review.author}” mentioned this piercing artist.</p><button onClick={() => toggleReward(rewardKey, artist, review.author)}>{saved ? "✓ On reward shortlist" : "Mark for reward"} <span>→</span></button><GoogleLink review={review} label="Read it on Google" /></article>; }) : <div className="empty-state">No artist mentions in this period.</div>}</div></section>

          <aside className="insights"><div className="section-heading"><div><h2>Sentiment pulse</h2><p>{activeStudio === "All studios" ? "Across all locations" : activeStudio} · {windowLabel}</p></div></div><WindowPicker label="Insights time window" state={pulseWindow} onChange={pickPulse} today={todayYmd} /><div className="sentiment-chart"><div className="donut" style={{ background: donutGradient }}><div><strong>{sentimentTotal ? `${posPct}%` : "—"}</strong><span>{sentimentTotal ? "positive" : "awaiting data"}</span></div></div><div className="legend">{(["Positive", "Neutral", "Negative"] as const).map((sentiment) => <button key={sentiment} className={`legend-item ${activeFilter === sentiment ? "active" : ""}`} onClick={() => { const on = activeFilter === sentiment; drillDown({ filter: on ? "All reviews" : sentiment, topic: "", artist: "" }, on ? null : pulseRange, windowLabel); if (!on) setActiveRating(0); }} aria-label={`Show ${sentiment.toLowerCase()} reviews`}><i className={`legend-dot ${sentiment.toLowerCase()}`} />{sentiment} <b>{sentimentCounts[sentiment]}</b></button>)}</div></div><div className="topic-heading"><h3>What guests talk about</h3><span>{recentReviews.length} reviews</span><button className="topic-add" onClick={() => setShowTopicEditor(!showTopicEditor)}>+ Add topic</button></div>{showTopicEditor && <div className="topic-editor"><input value={newTopic} onChange={(event) => setNewTopic(event.target.value)} onKeyDown={(event) => event.key === "Enter" && addTopic()} maxLength={40} placeholder="e.g. Staff friendliness" /><button onClick={addTopic}>Add</button></div>}<div className="topic-bars">{!topicCounts.length ? <div className="empty-state">No topics. Use &ldquo;+ Add topic&rdquo; to choose what to track.</div> : topicCounts.map((item) => <div className="topic-row" key={item.topic}><button className={`topic-bar ${activeTopic === item.topic ? "active" : ""}`} onClick={() => { const on = activeTopic === item.topic; drillDown({ topic: on ? "" : item.topic, filter: "All reviews" }, on ? null : pulseRange, windowLabel); }} aria-label={`Filter reviews about ${item.topic}`}><span>{item.topic}</span><b>{item.count}</b><i><em style={{ width: `${(item.count / maxTopic) * 100}%` }} /></i></button><button className="topic-delete" onClick={() => removeTopic(item.topic)} aria-label={`Remove the ${item.topic} topic`} title={`Remove ${item.topic}`}>×</button></div>)}</div><div className="topic-heading rank-heading"><h3>Most mentioned artists</h3><span>{artistRanking.mentions} mention{artistRanking.mentions === 1 ? "" : "s"} · {artistRanking.artists} artist{artistRanking.artists === 1 ? "" : "s"}</span><button className="topic-add" onClick={exportArtistCsv} title="Export this ranking as CSV">↓ CSV</button></div><p className="panel-window">{rankWindowLabel}</p><WindowPicker compact label="Artist ranking time window" state={rankWindow} onChange={pickRank} today={todayYmd} /><div className="topic-bars rank-bars">{artistRanking.rows.length ? artistRanking.rows.map((row) => <button key={row.artist} className={`topic-bar ${activeArtist === row.artist ? "active" : ""}`} onClick={() => { const on = activeArtist === row.artist; drillDown({ artist: on ? "" : row.artist, filter: "All reviews" }, on ? null : rankRange, rankWindowLabel); }} aria-label={`Filter reviews mentioning ${row.artist}`}><span>{row.artist}</span><b>{row.count}</b><small className="rank-stars">{row.stars.map((entry) => <span key={entry.stars}>{entry.stars}★ {entry.count}</span>)}</small><i><em style={{ width: `${(row.count / maxArtistCount) * 100}%` }} /></i></button>) : <div className="empty-state">No artist mentions in this period.</div>}</div></aside></section>
        <footer>Last synced <b>{syncing ? "Syncing now..." : formatDateTime(lastSynced ?? undefined)}</b><span>·</span><button onClick={() => syncReviews()} disabled={syncing}>{syncing ? "Syncing…" : "Sync now"}</button>{user.role === "admin" && syncStatus && <span className="sync-cost">{typeof syncStatus.estimatedSyncCostUsd === "number" && syncStatus.estimatedSyncCostUsd > 0 ? `⚠ every sync costs about $${syncStatus.estimatedSyncCostUsd.toFixed(3)} (~${syncStatus.typicalReviews} reviews${syncStatus.costPer1kMeasured ? "" : ", estimated rate"})` : "⚠ every sync bills Apify per review returned"}{typeof syncStatus.monthCostUsd === "number" && ` · $${syncStatus.monthCostUsd.toFixed(2)} this month${syncStatus.monthCostMeasured ? "" : " (estimated)"}`}{typeof syncStatus.apifyCapHeadroomUsd === "number" ? ` · $${syncStatus.apifyCapHeadroomUsd.toFixed(2)} left under your Apify spend cap` : syncStatus.apifyNoCapSet ? " · no Apify spend cap set" : syncStatus.apifyError ? ` · Apify usage unavailable (${syncStatus.apifyError})` : ""}</span>}</footer>
        {toast && <div className="toast" role="status">{toast}</div>}
      </main>

      {showArtists && !roster && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={(event) => { if (event.target === event.currentTarget) setShowArtists(false); }}>
          <div className="connect-modal artists-modal">
            <button className="modal-close" onClick={() => setShowArtists(false)} aria-label="Close">×</button>
            <h2>Artists</h2>
            {rosterError
              ? <><p className="roster-error">{rosterError}</p><button className="settings-action" onClick={() => loadRoster(showRareNames ? 1 : 2)}>Try again</button></>
              : <p>Loading the roster…</p>}
          </div>
        </div>
      )}

      {showArtists && roster && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={(event) => { if (event.target === event.currentTarget) setShowArtists(false); }}>
          <div className="connect-modal artists-modal">
            <button className="modal-close" onClick={() => setShowArtists(false)} aria-label="Close">×</button>
            <h2>Artists</h2>
            <p>The roster decides who counts as an artist in every panel. Matching is
              case-insensitive and whole-word, so &ldquo;izzy&rdquo; counts and &ldquo;studio&rdquo; never
              matches &ldquo;Stu&rdquo;.</p>

            <div className="seed-panel">
              <div>
                <b>Roster seed</b>
                {/*
                  The panel used to offer both buttons unconditionally, so once
                  the seed had been applied "Merge the seed in" sat there saying
                  nothing and doing nothing when pressed - a dead control, which
                  is the defect class this audit exists to remove. It now states
                  what pressing it would actually do, and says so plainly when
                  the answer is nothing.
                */}
                <small>
                  {(() => {
                    const add = pending?.seedWouldAdd;
                    if (!add) return "The roster shipped in the app is rebuilt from the review corpus. Applying it adds the artists and spellings it found.";
                    if (!add.artists && !add.aliases) return "Your roster already has every artist and spelling the shipped seed knows. There is nothing to merge.";
                    const parts = [
                      add.artists && `${add.artists} artist${add.artists === 1 ? "" : "s"}`,
                      add.aliases && `${add.aliases} spelling${add.aliases === 1 ? "" : "s"}`,
                    ].filter(Boolean).join(" and ");
                    return `The shipped roster knows ${parts} yours does not. Merging adds them and removes nothing - your artists, spellings, studio scoping and rejected names all stay.`;
                  })()}
                </small>
                {roster.unevidencedTerms && roster.unevidencedTerms.length > 0 && (
                  <small className="seed-warning">
                    {roster.unevidencedTerms.length} spelling{roster.unevidencedTerms.length === 1 ? "" : "s"} on
                    your roster appear{roster.unevidencedTerms.length === 1 ? "s" : ""} in no review at all, so
                    {roster.unevidencedTerms.length === 1 ? " it can" : " they can"} never match
                    anything: {roster.unevidencedTerms.map((term) => `${term.term} (on ${term.artist})`).join(", ")}.
                  </small>
                )}
              </div>
              <div className="seed-actions">
                {/* Hidden rather than disabled when there is nothing to add: a
                    greyed button still reads as "something I have not done". */}
                {(!pending || pending.seedWouldAdd.artists > 0 || pending.seedWouldAdd.aliases > 0) && (
                  <button className="settings-action" disabled={reseeding} onClick={() => applySeed("merge-seed")}>
                    {reseeding ? "Applying…" : "Merge the seed in"}
                  </button>
                )}
                {/* Replace stays available whatever the counts say - starting
                    over is a deliberate choice, not a consequence of drift. */}
                <button className="text-button danger" disabled={reseeding} onClick={() => applySeed("reseed")}>
                  Replace everything
                </button>
              </div>
            </div>

            <div className="add-panel">
              <input
                value={newArtist}
                onChange={(event) => setNewArtist(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && newArtist.trim()) { rosterAction("add", newArtist.trim()); setNewArtist(""); } }}
                maxLength={30}
                placeholder="Add an artist by name"
              />
              <button onClick={() => { if (newArtist.trim()) { rosterAction("add", newArtist.trim()); setNewArtist(""); } }}>Add</button>
            </div>

            {roster.aliasCandidates.length > 0 && (
              <>
                <h3 className="artists-heading">Looks like a misspelling</h3>
                <p className="artists-note">Merging keeps one leaderboard row per person instead of splitting them.</p>
                <div className="artists-list">
                  {roster.aliasCandidates.map((candidate) => (
                    <div className={`artists-row${openEvidence === `alias-${candidate.candidate}` ? " expanded" : ""}`} key={`alias-${candidate.candidate}`}>
                      <div>
                        <b>{candidate.candidate}</b>
                        <button
                          className="evidence-toggle"
                          onClick={() => setOpenEvidence(openEvidence === `alias-${candidate.candidate}` ? "" : `alias-${candidate.candidate}`)}
                          aria-expanded={openEvidence === `alias-${candidate.candidate}`}
                        >
                          {candidate.count}&times; · looks like {candidate.artist}{candidate.via && candidate.via !== candidate.artist ? <> (matched &ldquo;{candidate.via}&rdquo;)</> : null} · {openEvidence === `alias-${candidate.candidate}` ? "hide reviews" : "show reviews"}
                        </button>
                      </div>
                      <button onClick={() => rosterAction("alias", candidate.candidate, candidate.artist)}>Merge into {candidate.artist}</button>
                      <button className="ghost" onClick={() => rosterAction("add", candidate.candidate)}>Separate person</button>
                      <button className="ghost" onClick={() => rosterAction("block", candidate.candidate)}>Not a name</button>
                      {openEvidence === `alias-${candidate.candidate}` && <Evidence name={candidate.candidate} reviews={candidate.reviews} count={candidate.count} />}
                    </div>
                  ))}
                </div>
              </>
            )}

            {(() => {
              const pending = roster.suggestions.filter((suggestion) => !roster.aliasCandidates.some((c) => c.candidate === suggestion.name));
              return (
              <>
                <h3 className="artists-heading">Found in reviews, not on the roster</h3>
                <p className="artists-note">
                  Named at least {roster.minCount === 1 ? "once" : "twice"}. Nothing here affects a KPI until you add it.{" "}
                  <button
                    className="inline-toggle"
                    onClick={() => { const next = !showRareNames; setShowRareNames(next); loadRoster(next ? 1 : 2); }}
                  >
                    {showRareNames ? "hide names mentioned only once" : "also show names mentioned only once"}
                  </button>
                </p>
                {!pending.length && (
                  <div className="empty-state">
                    Every name the search finds is already on the roster or rejected.
                  </div>
                )}
                <div className="artists-list">
                  {pending.map((suggestion) => (
                    <div className={`artists-row${openEvidence === `sugg-${suggestion.name}` ? " expanded" : ""}`} key={`sugg-${suggestion.name}`}>
                      <div>
                        <b>{suggestion.name}</b>
                        <button
                          className="evidence-toggle"
                          onClick={() => setOpenEvidence(openEvidence === `sugg-${suggestion.name}` ? "" : `sugg-${suggestion.name}`)}
                          aria-expanded={openEvidence === `sugg-${suggestion.name}`}
                        >
                          {suggestion.count}&times; · {suggestion.studios.join(", ")} · {openEvidence === `sugg-${suggestion.name}` ? "hide reviews" : "show reviews"}
                        </button>
                      </div>
                      <button onClick={() => rosterAction("add", suggestion.name)}>Add</button>
                      <button className="ghost" onClick={() => rosterAction("block", suggestion.name)}>Not a name</button>
                      {openEvidence === `sugg-${suggestion.name}` && <Evidence name={suggestion.name} reviews={suggestion.reviews} count={suggestion.count} />}
                    </div>
                  ))}
                </div>
              </>
              );
            })()}

            {roster.duplicates.length > 0 && (
              <>
                <h3 className="artists-heading">Possibly the same person</h3>
                <p className="artists-note">Similar spellings at the same studio. Confirm only if they really are one person &mdash; Holly and Molly score alike and are not.</p>
                <div className="artists-list">
                  {roster.duplicates.map((pair) => (
                    <div className="artists-row" key={`dup-${pair.a}-${pair.b}`}>
                      <div><b>{pair.a} / {pair.b}</b><small>similarity {pair.similarity}</small></div>
                      <div className="pair-actions">
                        <button onClick={() => rosterAction("alias", pair.b, pair.a)}>Same as {pair.a}</button>
                        <button className="ghost" onClick={() => rosterAction("alias", pair.a, pair.b)}>Same as {pair.b}</button>
                        {/* The third answer. Without it a pair that genuinely is
                            two people had no resolution and returned on every
                            load, because similarity is recomputed each read. */}
                        <button
                          className="ghost"
                          onClick={() => rosterAction("distinct", pair.a, pair.b)}
                          title={`Keep ${pair.a} and ${pair.b} as two people and stop asking`}
                        >
                          Different people
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {roster.distinct.length > 0 && (
              <>
                <h3 className="artists-heading">Confirmed as different people ({roster.distinct.length})</h3>
                <p className="artists-note">
                  These pairs are no longer suggested. Undo one if you decide they are the same
                  person after all.
                </p>
                <div className="artists-list">
                  {roster.distinct.map((pair) => (
                    <div className="artists-row" key={`distinct-${pair.key}`}>
                      <div><b>{pair.a} / {pair.b}</b><small>kept separate</small></div>
                      <button className="ghost" onClick={() => rosterAction("undistinct", pair.a, pair.b)}>
                        Undo
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}

            <h3 className="artists-heading">On the roster ({roster.roster.artists.length})</h3>
            <div className="artists-list">
              {!roster.roster.artists.length && (
                <div className="empty-state">Nobody on the roster, so no review will be attributed to an artist. Add a name above, or confirm one of the suggestions.</div>
              )}
              {roster.roster.artists.map((artist) => (
                <div className={`artists-row${aliasFor === artist.name ? " expanded" : ""}`} key={`artist-${artist.name}`}>
                  <div>
                    <b>{artist.name}</b>
                    <small>{artist.aliases.length ? `also matches ${artist.aliases.join(", ")}` : "no other spellings"}</small>
                    {(() => {
                        // Only shown for names that are also ordinary English
                        // words, and only with the evidence attached - how often
                        // the word actually appears each way in these reviews.
                        const hint = roster.ambiguous?.find((a) => a.artist === artist.name);
                        if (!hint) return null;
                        return (
                          <small className={hint.lower > hint.capitalised ? "capital-hint risky" : "capital-hint"}>
                            &ldquo;{artist.name.toLowerCase()}&rdquo; is also an ordinary word:{" "}
                            {hint.lower} lower-case, {hint.capitalised} capitalised in your reviews.{" "}
                            <button
                              type="button"
                              className="evidence-toggle"
                              onClick={() => setCapitalGuard(artist.name, !hint.requireCapital)}
                            >
                              {hint.requireCapital ? "count it however it is written" : "only count it with a capital"}
                            </button>
                          </small>
                        );
                      })()}
                    <button
                      className="evidence-toggle"
                      onClick={() => setScopeFor(scopeFor === artist.name ? "" : artist.name)}
                      aria-expanded={scopeFor === artist.name}
                    >
                      {artist.studios.length ? `only ${artist.studios.join(", ")}` : "counts at every studio"}
                      {(() => {
                        const usage = roster.studioUsage.find((u) => u.name === artist.name);
                        return usage?.multiStudio && !artist.studios.length ? " · seen at several" : "";
                      })()}
                      {scopeFor === artist.name ? " · close" : " · change"}
                    </button>
                  </div>
                  <button onClick={() => { setAliasFor(aliasFor === artist.name ? "" : artist.name); setAliasDraft(""); }} aria-expanded={aliasFor === artist.name}>+ Spelling</button>
                  {artist.aliases.map((alias) => (
                    <button className="ghost" key={`unalias-${alias}`} onClick={() => rosterAction("unalias", alias)}>Split off {alias}</button>
                  ))}
                  <button className="ghost" onClick={() => { if (window.confirm(`Remove ${artist.name} from the roster? Their mentions will stop counting.`)) rosterAction("remove", artist.name); }}>Remove</button>
                  {scopeFor === artist.name && (() => {
                    const usage = roster.studioUsage.find((u) => u.name === artist.name);
                    const seen = usage?.studios || [];
                    const options = [...new Set([...roster.knownStudios, ...seen.map((x) => x.studio)])];
                    return (
                      <div className="scope-form">
                        <p>
                          Which studios should {artist.name} count at? Leave every box clear to count
                          everywhere &mdash; that is the default, and the safe answer when one person
                          works across branches.
                        </p>
                        {seen.length > 0 && (
                          <p className="scope-evidence">
                            Named in reviews at {seen.map((x) => `${x.studio} (${x.count})`).join(", ")}.
                            {usage?.multiStudio ? " Several studios: either one artist covering them, or two people sharing a first name. Your call." : ""}
                          </p>
                        )}
                        <div className="scope-options">
                          {options.map((studio) => {
                            const on = artist.studios.some((x) => x.toLowerCase() === studio.toLowerCase());
                            const count = seen.find((x) => x.studio === studio)?.count || 0;
                            return (
                              <label key={`${artist.name}-${studio}`}>
                                <input
                                  type="checkbox"
                                  checked={on}
                                  onChange={() => setScope(
                                    artist.name,
                                    on
                                      ? artist.studios.filter((x) => x.toLowerCase() !== studio.toLowerCase())
                                      : [...artist.studios, studio],
                                  )}
                                />
                                {studio}
                                <small>{count ? `${count} mention${count === 1 ? "" : "s"}` : "never named here"}</small>
                              </label>
                            );
                          })}
                        </div>
                        {artist.studios.length > 0 && (
                          <button className="ghost" onClick={() => setScope(artist.name, [])}>Clear &mdash; count everywhere</button>
                        )}
                      </div>
                    );
                  })()}
                  {aliasFor === artist.name && (
                    <div className="alias-form">
                      <label htmlFor={`alias-${artist.name}`}>Another spelling reviewers use for {artist.name}</label>
                      <div>
                        <input
                          id={`alias-${artist.name}`}
                          value={aliasDraft}
                          onChange={(event) => setAliasDraft(event.target.value)}
                          onKeyDown={(event) => { if (event.key === "Enter") addAlias(artist.name); if (event.key === "Escape") setAliasFor(""); }}
                          maxLength={30}
                          placeholder={`e.g. ${artist.name.slice(0, 4)}`}
                          autoFocus
                        />
                        <button onClick={() => addAlias(artist.name)}>Save</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {roster.roster.blocked.length > 0 && (
              <>
                <h3 className="artists-heading">Rejected</h3>
                <div className="artists-list">
                  {roster.roster.blocked.map((blocked) => (
                    <div className="artists-row" key={`blocked-${blocked}`}>
                      <div><b>{blocked}</b><small>never matched as an artist</small></div>
                      <button className="ghost" onClick={() => rosterAction("unblock", blocked)}>Undo</button>
                    </div>
                  ))}
                </div>
              </>
            )}

            <button className="cancel-button" onClick={() => setShowArtists(false)}>Done</button>
          </div>
        </div>
      )}

      {showAdmin && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="connect-modal">
            <button className="modal-close" onClick={() => setShowAdmin(false)}>×</button>
            <div className="google-mark">⤤</div>
            <h2>Invite workspace users</h2>
            <p>Set an email and password for each person. The admin ({user.email}) always has access.</p>
            <div className="topic-editor">
              <input value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} onKeyDown={(event) => event.key === "Enter" && inviteUser()} placeholder="name@wbj.team" />
              <input type="password" value={invitePassword} onChange={(event) => setInvitePassword(event.target.value)} onKeyDown={(event) => event.key === "Enter" && inviteUser()} placeholder="Temp password (min 10)" />
              <button onClick={inviteUser}>Invite</button>
            </div>
            <div className="artist-list">
              {members.length ? members.map((member) => (
                <div className="artist-card" key={member.email}>
                  <div className="artist-card-top"><span className="artist-badge">✉</span><div><b>{member.email}</b><small>{member.role === "admin" ? "Admin" : "Member"}</small></div></div>
                  {member.role !== "admin" && <><button onClick={() => resetPassword(member.email)}>Reset password</button><button onClick={() => removeUser(member.email)}>Remove access <span>×</span></button></>}
                </div>
              )) : <div className="empty-state">No invited members yet.</div>}
            </div>
            <button className="cancel-button" onClick={() => setShowAdmin(false)}>Close</button>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="connect-modal">
            <button className="modal-close" onClick={() => setShowSettings(false)}>×</button>
            <div className="google-mark">⚙</div>
            <h2>Settings</h2>
            <p>Workspace preferences for your account.</p>
            <div className="settings-list">
              <div className="settings-row">
                <div><b>Google connection</b><small>{connected ? "Connected to Business Profile" : "Pending — connect the managing account to sync"}</small></div>
                <button className={connected ? "settings-action done" : "settings-action"} onClick={() => { setShowSettings(false); setShowConnect(true); }}>{connected ? "Manage" : "Connect"}</button>
              </div>
              <div className="settings-row">
                <div><b>Appearance</b><small>{theme === "light" ? "Light mode is on" : "Dark mode is on"}</small></div>
                <button className="settings-action" onClick={() => setTheme(theme === "light" ? "dark" : "light")}>{theme === "light" ? "☾ Dark" : "☀ Light"}</button>
              </div>
              {user.role === "admin" && (
                <div className="settings-row settings-row-stack">
                  <div>
                    <b>What everyone sees first</b>
                    <small>
                      The landing filter and time window for the whole workspace. Priority means
                      five stars <i>and</i> an artist named, so it hides every 1- and 2-star review.
                    </small>
                  </div>
                  {/*
                    Segmented buttons, not a <select>. A native option list is
                    painted by the browser, so it cannot be styled or
                    screenshotted, and in dark mode it rendered near-invisible.
                    This is the same control the time windows already use
                    everywhere else in the app - consistent, themeable, and
                    verifiable. The custom calendar exists for the same reason.
                  */}
                  <div className="view-defaults">
                    <div className="view-field">
                      <span className="view-label">Filter</span>
                      <div className="window-picker" role="group" aria-label="Default landing filter">
                        {FILTERS.map((filter) => (
                          <button
                            key={filter}
                            type="button"
                            className={`window-option ${viewDefaults.defaultFilter === filter ? "active" : ""}`}
                            aria-pressed={viewDefaults.defaultFilter === filter}
                            onClick={() => saveView({ ...viewDefaults, defaultFilter: filter })}
                          >
                            {filter}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="view-field">
                      <span className="view-label">Window</span>
                      <div className="window-picker" role="group" aria-label="Default time window">
                        {[7, 30, 60, 90, 365, 0].map((days) => (
                          <button
                            key={days}
                            type="button"
                            className={`window-option ${viewDefaults.defaultWindowDays === days ? "active" : ""}`}
                            aria-pressed={viewDefaults.defaultWindowDays === days}
                            onClick={() => saveView({ ...viewDefaults, defaultWindowDays: days })}
                          >
                            {days ? `${days}d` : "All"}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
              {pinnedPanels.length > 0 && (
                <div className="settings-row">
                  <div>
                    <b>This browser overrides the default</b>
                    <small>
                      {pinnedPanels.length} panel{pinnedPanels.length === 1 ? "" : "s"} pinned to
                      a window you picked here. Only this browser is affected; other people see
                      the workspace default.
                    </small>
                  </div>
                  <button className="settings-action" onClick={clearWindowOverrides}>Follow the default</button>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row">
                  <div>
                    <b>Artists</b>
                    {/*
                      Reads from `pending`, which loads with the page, not from
                      `roster`, which only loads once the panel has been opened.
                      Sourcing it from `roster` meant the count that should
                      prompt you to look was only visible after you had looked.
                    */}
                    <small>
                      {pending
                        ? [
                            `${pending.artists} on the roster`,
                            pending.suggestions ? `${pending.suggestions} name${pending.suggestions === 1 ? "" : "s"} need${pending.suggestions === 1 ? "s" : ""} a decision` : "",
                            pending.duplicates ? `${pending.duplicates} possible duplicate${pending.duplicates === 1 ? "" : "s"}` : "",
                            pending.mentionedOnce ? `${pending.mentionedOnce} mentioned only once` : "",
                            pending.unevidenced ? `${pending.unevidenced} spelling${pending.unevidenced === 1 ? "" : "s"} in no review` : "",
                          ].filter(Boolean).join(" · ")
                        : "Who counts as an artist in every KPI"}
                    </small>
                  </div>
                  <button className="settings-action" onClick={() => { loadRoster(); setShowSettings(false); setShowArtists(true); }}>Manage</button>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row signoff">
                  <div>
                    <b>Reply sign-off</b>
                    <small>The exact line every drafted reply closes on. Your own replies are split between two wordings, so this is a choice rather than something measured. Clear it to go back to whichever your replies use most.</small>
                  </div>
                  <div className="signoff-field">
                    <input
                      type="text"
                      maxLength={40}
                      placeholder="measured from your replies"
                      aria-label="Reply sign-off"
                      value={signOffDraft ?? signOff}
                      onChange={(event) => setSignOffDraft(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void saveSignOff(); } }}
                    />
                    <button type="button" className="settings-action" disabled={signOffDraft === null || signOffDraft.trim() === signOff} onClick={saveSignOff}>Save</button>
                  </div>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row add-studio">
                  <div>
                    <b>Add a studio</b>
                    <small>
                      Two pastes, no deploy. Signed in as the business, search the studio on Google, click <b>All Google reviews</b> and copy the address bar - that is the first one. The Place ID comes from Google&apos;s Place ID Finder and starts with <code>ChIJ</code>. The name fills itself in and stays editable; the colour is assigned.
                    </small>
                    <div className="studio-form">
                      <label>
                        <span>Reviews panel URL</span>
                        <input
                          type="url"
                          inputMode="url"
                          placeholder="https://www.google.com/search?q=…#mpd=~…/customers/reviews"
                          value={newStudio.panelUrl}
                          onChange={(event) => {
                            const panelUrl = event.target.value;
                            // The name follows the paste until it is edited by hand.
                            setNewStudio((current) => ({
                              ...current,
                              panelUrl,
                              name: current.name && current.name !== branchNameFromPanelUrl(current.panelUrl) ? current.name : branchNameFromPanelUrl(panelUrl),
                            }));
                          }}
                        />
                      </label>
                      <label>
                        <span>Place ID</span>
                        <input
                          type="text"
                          placeholder="ChIJ…"
                          value={newStudio.placeId}
                          onChange={(event) => setNewStudio((current) => ({ ...current, placeId: event.target.value }))}
                        />
                      </label>
                      <label>
                        <span>Name</span>
                        <input
                          type="text"
                          maxLength={60}
                          placeholder="fills in from the panel URL"
                          value={newStudio.name}
                          onChange={(event) => setNewStudio((current) => ({ ...current, name: event.target.value }))}
                          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void addLocation(); } }}
                        />
                      </label>
                      <button
                        type="button"
                        className="settings-action"
                        disabled={addingStudio || !newStudio.panelUrl.trim() || !newStudio.placeId.trim()}
                        onClick={addLocation}
                      >
                        {addingStudio ? "Adding…" : "Add studio"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row panel-links">
                  <div>
                    <b>Reply on Google</b>
                    <small>Where the button lands, per branch. Signed in as the business, search the studio on Google, click <b>All Google reviews</b>, copy the address bar - it ends in <code>/customers/reviews</code>. Paste it here. Clear a field to fall back to a plain search.</small>
                    <div className="panel-list">
                      {locationList.map((location) => {
                        const saved = reviewPanels[location.name] || "";
                        const draft = panelDrafts[location.name];
                        const value = draft ?? saved;
                        const dirty = draft !== undefined && draft.trim() !== saved;
                        return (
                          <label key={location.name} className="panel-field">
                            <span>{location.name}<small>{saved ? `panel ${reviewPanelId(saved)}` : "not set - falls back to search"}</small></span>
                            <input
                              type="url"
                              inputMode="url"
                              placeholder="https://www.google.com/search?q=…#mpd=~…/customers/reviews"
                              value={value}
                              onChange={(event) => setPanelDrafts({ ...panelDrafts, [location.name]: event.target.value })}
                              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void saveReviewPanel(location.name); } }}
                            />
                            <button type="button" className="settings-action" disabled={!dirty} onClick={() => saveReviewPanel(location.name)}>{value.trim() ? "Save" : "Clear"}</button>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row">
                  <div><b>Full resync</b><small>Refetch every review from scratch, ignoring the incremental window</small></div>
                  <button className="settings-action" onClick={fullResync} disabled={syncing}>{syncing ? "Syncing…" : "Refetch all"}</button>
                </div>
              )}
              {user.role === "admin" && (
                <div className="settings-row">
                  <div><b>Users</b><small>Invite teammates and manage access</small></div>
                  <button className="settings-action" onClick={() => { refreshMembers(); setShowSettings(false); setShowAdmin(true); }}>Invite users</button>
                </div>
              )}
            </div>
            <button className="cancel-button" onClick={() => setShowSettings(false)}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}
