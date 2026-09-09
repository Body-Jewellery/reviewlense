import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./store";

/**
 * Artist-mention extraction.
 *
 * The previous approach was a hand-rolled grammar over free text: a name had to
 * follow a preposition, or be the first word of the review followed by "was" and
 * one of five adjectives. Measured against the live corpus it found 106 of 465
 * texted reviews and missed 66% of reviews naming a known artist.
 *
 * This is a gazetteer (roster) matcher instead: the roster decides who is an
 * artist, and heuristics only ever *propose* names a human then confirms. The
 * split is justified by this corpus, not by a general claim about gazetteers -
 * every branch sits inside a John Lewis, so a broadened "capitalised word near a
 * positive adjective" rule reports the venue, the brand and the branch as top
 * performers.
 *
 * Two findings from Song, Lawrie, Finin & Mayfield, "Gazetteer Generation for
 * Neural Named Entity Recognition" (FLAIRS-33, 2020) shaped the details: they
 * accept one-word gazetteer matches only "for the PER type, due to the frequency
 * of one-word person names" - which is exactly a staff first-name list - and they
 * drop partial matching where "it produces too many false matches", which is why
 * every match here is word-boundary anchored rather than a substring test.
 *
 * So: the roster decides who is an artist, and discovery only ever suggests.
 */

export type RosterArtist = {
  /** The canonical spelling shown in the UI. */
  name: string;
  /** Misspellings and nicknames that mean the same person. */
  aliases: string[];
  /**
   * Studios this artist works at. EMPTY MEANS EVERY STUDIO, which is the
   * default on purpose: scoping a name to the wrong branch causes splitting -
   * one artist who covers two shops becomes two rows - and that is the mirror
   * of the alias problem. Nothing is scoped until someone chooses to scope it.
   */
  studios: string[];
  /**
   * Require a capital letter in the review before this name counts.
   *
   * Off by default, because a customer writing "boo" in lower case is still
   * naming Boo - measured, that rule was costing her 2 of her 20 mentions, and
   * every other ordinary-word name on the roster (Jade, Holly, Brook) has no
   * lower-case occurrence at all, so the rule was earning nothing.
   *
   * It stays available per artist because one name is a genuine landmine:
   * "will" appears 59 times in these reviews as an ordinary word ("will be
   * back", "will definitely return") against 18 capitalised. Hire a Will and
   * case-insensitive matching hands him 59 reviews he had nothing to do with.
   * So the guard is a switch the owner can throw on the one name that needs it,
   * not a list of guesses applied to everyone.
   */
  requireCapital?: boolean;
  /**
   * How Shopify spells this person: the staff member's full name(s) exactly as
   * they appear on POS orders - "Isabelle Barnes" for Izzy. An array because
   * one person can carry two Shopify staff records over time.
   *
   * Read by the payroll calculation to put review bonuses on the right wage
   * line. It lives on the roster, not in a separate table, so identity has one
   * home: an alias, a scope or a Shopify spelling added here reaches the
   * leaderboard and the payroll in the same write.
   */
  shopifyNames?: string[];
};

export type Roster = {
  artists: RosterArtist[];
  /** Terms explicitly rejected - venue, brand, anything a suggestion got wrong. */
  blocked: string[];
  /**
   * Pairs the owner has judged to be two different people, as `pairKey` keys.
   *
   * Similarity is recomputed from the roster on every read, so without this a
   * pair that scores above the threshold is proposed again forever. Holly and
   * Molly score 0.75 and are two people; the panel offered them on every single
   * load, with no way to say so. Rejecting a name was already remembered in
   * `blocked` - rejecting a *merge* was not, and the two decisions deserve the
   * same treatment.
   */
  distinctPairs: string[];
  updatedAt: string | null;
};

/**
 * Order-independent key for a pair of names.
 *
 * Sorted and lower-cased so "Holly/Molly" and "molly / Holly" are the same
 * decision. Without that, the panel would re-offer the pair as soon as the
 * roster order changed and the two names swapped sides.
 */
export function pairKey(a: string, b: string) {
  return [a.trim().toLowerCase(), b.trim().toLowerCase()].sort().join("|");
}

/**
 * First names that are also ordinary English words.
 *
 * This used to CHANGE MATCHING: any roster entry in the set counted only when
 * capitalised. That was a hardcoded guess applied to real staff, and it was
 * wrong - "a great piercer called boo" and "Thank you boo" are both Boo, and
 * both were dropped.
 *
 * It is now only a HINT. The API reports which roster names are in this set
 * along with how often the word appears lower-case in the actual reviews, so
 * the owner can decide whether that particular name needs the guard. Matching
 * is case-insensitive unless they say otherwise.
 */
export const AMBIGUOUS = new Set([
  "amber", "angel", "art", "bill", "boo", "brook", "chase", "dawn", "drew", "faith",
  "frank", "grace", "holly", "hope", "iris", "ivy", "jade", "joy", "lane", "mark",
  "may", "olive", "pearl", "reed", "rich", "rose", "ruby", "sage", "sky", "star",
  "storm", "summer", "sunny", "will", "wren",
]);

/**
 * English function words: closed grammatical classes that are never given as a
 * first name.
 *
 * This exists because the discovery grammar proposes a capitalised word followed
 * by a verb, and an English sentence very often starts with exactly that. Every
 * one of these was actually offered to the owner as a member of staff:
 *
 *   "Never had this issue before"                 -> Never
 *   "Have had most my piercings done at Tish Lyon" -> Have
 *   "Was made at ease at all times"                -> Was
 *   "Which is everything!"                         -> Which
 *   "Who was so friendly and professional"         -> Who
 *   "Our piercer (sadly I don't know her name)"    -> Our
 *
 * It is a separate set from NEVER_AN_ARTIST on purpose. That list is about THIS
 * business - the venue, the branches, piercing vocabulary - and grows by
 * observation. This one is about the English language, is genuinely closed, and
 * needs no maintenance. Adding words to the business list one at a time as they
 * surfaced was whack-a-mole; naming the grammatical class ends it.
 *
 * Every word that is ALSO a real first name is deliberately absent - Grace,
 * Hope, Joy, May, Will, Faith, Summer, Rose, Frank. Those belong to the
 * per-artist capitalisation switch, which is a decision, not a prohibition.
 *
 * Measured over the 465 texted reviews: the grammar proposes 59 distinct
 * candidates, this set suppresses exactly those 6, and no roster name, no known
 * real artist and no other candidate collides with it.
 */
const FUNCTION_WORDS = new Set([
  // pronouns and possessives
  "our", "ours", "us", "them", "their", "theirs", "your", "yours", "its", "whom", "whose",
  "who", "which", "whatever", "myself", "yourself", "herself", "himself", "themselves", "ourselves",
  // auxiliaries and copulas
  "was", "were", "am", "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "can", "could", "shall", "should", "would", "might", "must", "cannot",
  // adverbs and negators
  "never", "always", "also", "still", "quite", "rather", "perhaps", "maybe", "already",
  "almost", "nearly", "just", "only", "even", "ever", "yet", "soon", "later", "often",
  // determiners and quantifiers
  "an", "some", "any", "every", "each", "most", "much", "many", "few", "several",
  "another", "other", "others", "none", "neither", "either",
  // conjunctions and prepositions
  "and", "or", "nor", "but", "because", "since", "while", "when", "where", "why", "how",
  "unless", "until", "though", "although", "however", "therefore", "whereas",
  "during", "through", "throughout", "within", "without", "about", "into", "onto", "upon",
  "over", "under", "above", "below", "between", "among", "against", "along", "across",
  // discourse
  "yes", "please", "sorry", "hello", "hi", "well", "okay", "ok",
]);

/** Never a member of staff, however the grammar reads. */
const NEVER_AN_ARTIST = new Set([
  // the venue every branch sits inside, and the business itself
  "john", "lewis", "tish", "lyon", "sentilense",
  // branches and their locations
  "oxford", "street", "liverpool", "bluewater", "trafford", "edinburgh", "manchester",
  "london", "dartford", "greenhithe", "stretford", "parkway", "quarter", "centre",
  "james", "leith", "peel", "avenue",
  // piercing and jewellery vocabulary that gets capitalised mid-sentence
  "helix", "conch", "tragus", "daith", "lobe", "septum", "rook", "flat", "titanium",
  "gold", "silver", "nostril", "navel", "industrial", "snug", "forward",
  // calendar
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "june", "july", "august", "september",
  "october", "november", "december", "christmas", "easter",
  // frequent sentence-initial words and pronouns that look like names
  "the", "she", "he", "they", "we", "i", "it", "my", "her", "his", "their", "this",
  "that", "there", "then", "very", "really", "highly", "would", "will", "thank",
  "thanks", "amazing", "great", "lovely", "excellent", "fantastic", "brilliant",
  "definitely", "absolutely", "google", "instagram", "facebook", "tiktok",
  "mum", "mom", "nan", "nana", "dad", "daughter", "son", "sister", "brother",
  "friend", "girls", "ladies", "staff", "team", "everyone", "service", "place",
  "shop", "store", "studio", "appointment", "piercing", "piercer", "jewellery",
  // words the discovery grammar proposed on the real corpus and got wrong
  "rock", "everything", "aftercare", "all", "anyone", "again", "overall", "both",
  "after", "before", "such", "even", "once", "made", "having", "got", "came",
  "went", "start", "enough", "choosing", "nothing", "someone", "somebody",
  // measured on the 465 texted reviews, not guessed: each of these is a name the
  // grammar actually proposed. "you"/"germany" arrived with the "are" verb,
  // "prices"/"morphosis"/"street" with "were", "fab" from "Fab service" and
  // "Fab piercer", "st" and "birmingham" from "from St"/"from Birmingham".
  "you", "germany", "prices", "morphosis", "fab", "st", "birmingham",
  // competitor and brand names that appear in comparisons
  "maria", "tash", "neilmed",
]);

const file = () => path.join(process.env.DATA_DIR || ".data", "artists.json");

/**
 * Seeded so the feature works on deploy rather than showing nothing until
 * someone curates a list. Edit in Settings; once artists.json exists on the
 * volume this default is never consulted again.
 *
 * PROVENANCE MATTERS HERE. The first version of this list was built from the
 * names the OLD broken extractor happened to surface, ranked by frequency. That
 * was circular - it used the output of the bug being fixed to decide who counts
 * as staff - and it silently lost real artists. Paige was named in six reviews
 * but the old rules caught only one of them ("Paige was incredible", the sole
 * phrasing they recognised), so she scored 1, ranked 26th, and fell below the
 * cut. Four aliases in that version (Izzie, Izzi, Issy, Hanna) appeared in no
 * review at all.
 *
 * This list is regenerated by the CURRENT discovery grammar over the same
 * corpus, so the seed and the suggestions cannot disagree. The rule applied:
 *
 *   - an artist is included iff discovery proposes the name at >= 2 mentions
 *   - an alias is included only if that spelling ACTUALLY OCCURS in a review
 *     and is an unambiguous variant or diminutive of the canonical name
 *   - names that are merely similar stay separate and are surfaced as merge
 *     suggestions: Gemma/Jemma and Holly/Molly both score 0.75 at a shared
 *     studio, and Holly and Molly are demonstrably different people
 *
 * ONE DELIBERATE EXCEPTION, stated rather than hidden: Inka has a single
 * mention and so falls below the threshold, but it is a confirmed artist. The
 * suggestions panel can list single-mention names precisely so a real artist
 * below the threshold is never unreachable again.
 */
export const DEFAULT_ROSTER: Roster = {
  artists: [
    { name: "Gemma", aliases: [], studios: [] },
    { name: "Jemma", aliases: [], studios: [] },
    { name: "Stephanie", aliases: ["Steph"], studios: [] },
    { name: "Izzy", aliases: [], studios: [] },
    { name: "Courtney", aliases: [], studios: [] },
    { name: "Boo", aliases: [], studios: [] },
    { name: "Shannon", aliases: [], studios: [] },
    { name: "Rokas", aliases: ["Rocas", "Rok"], studios: [] },
    { name: "Mia", aliases: [], studios: [] },
    { name: "Hannah", aliases: [], studios: [] },
    { name: "Jade", aliases: [], studios: [] },
    { name: "Rianna", aliases: ["Rihanna", "Riana", "Rhianna"], studios: [] },
    { name: "Tyler", aliases: [], studios: [] },
    { name: "Mollie", aliases: ["Molly"], studios: [] },
    { name: "Beatrice", aliases: [], studios: [] },
    { name: "Fiona", aliases: [], studios: [] },
    { name: "Paige", aliases: [], studios: [] },
    { name: "Yumi", aliases: [], studios: [] },
    { name: "Holly", aliases: [], studios: [] },
    { name: "Federica", aliases: ["Federila", "Fed"], studios: [] },
    { name: "Brooke", aliases: ["Brook"], studios: [] },
    { name: "Joa", aliases: [], studios: [] },
    { name: "Conor", aliases: ["Connor"], studios: [] },
    { name: "India", aliases: ["Indi"], studios: [] },
    { name: "Lauren", aliases: [], studios: [] },
    { name: "Valentina", aliases: [], studios: [] },
    { name: "Inka", aliases: [], studios: [] },
  ],
  blocked: [],
  distinctPairs: [],
  updatedAt: null,
};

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

export function readRoster(): Roster {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), "utf8")) as Roster;
    if (!parsed || !Array.isArray(parsed.artists)) return clone(DEFAULT_ROSTER);
    return {
      artists: parsed.artists
        .filter((a) => a && typeof a.name === "string" && a.name.trim())
        .map((a) => ({
          name: a.name.trim(),
          aliases: Array.isArray(a.aliases) ? a.aliases.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [],
          studios: Array.isArray(a.studios) ? a.studios.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [],
          // Absent means off, which is the default: match whatever the case.
          ...(a.requireCapital === true ? { requireCapital: true } : {}),
          // Kept only when non-empty, so a roster saved before the field existed
          // reads back unchanged and the seed comparison in the self-check holds.
          ...(Array.isArray(a.shopifyNames) && a.shopifyNames.some((x) => typeof x === "string" && x.trim())
            ? { shopifyNames: [...new Set(a.shopifyNames.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()))] }
            : {}),
        })),
      blocked: Array.isArray(parsed.blocked) ? parsed.blocked.filter((b) => typeof b === "string") : [],
      // Normalised on read as well as on write: a hand-edited file, or one
      // written before this field existed, must not resurrect a merge the owner
      // already rejected - nor silently keep a malformed entry that matches
      // nothing.
      distinctPairs: Array.isArray(parsed.distinctPairs)
        ? [...new Set(parsed.distinctPairs.filter((x): x is string => typeof x === "string" && x.includes("|")).map((x) => {
            const [left, right] = x.split("|");
            return pairKey(left, right);
          }))]
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return clone(DEFAULT_ROSTER);
  }
}

/**
 * Adds what the shipped seed knows to a saved roster, without removing anything.
 *
 * This exists because a seed improvement otherwise reaches nobody: `readRoster`
 * consults DEFAULT_ROSTER only when no roster file exists, so an install that
 * saved a roster weeks ago keeps whatever it had. The owner was still being
 * offered "Rhianna", "Federila" and "Rok" as new names when all three are
 * already evidenced aliases in the current seed.
 *
 * It lives here, not in the route, because the self-check has to exercise the
 * SAME code the route runs. A first version was reimplemented in the test and
 * the two drifted immediately - the copy forgot the blocked check and happily
 * reinstated a name the owner had rejected.
 *
 * Rules, all of them about not overriding a human decision:
 * - a blocked term is never reintroduced, as name or alias;
 * - an alias already owned by a different artist is left alone, because moving
 *   it would silently transfer that person's reviews;
 * - `studios` is never imported - the seed never scopes, and applying a scope
 *   nobody chose would silently drop reviews from other branches.
 */
export function mergeSeed(current: Roster, seed: Roster = DEFAULT_ROSTER) {
  // structuredClone carries blocked and distinctPairs across untouched, which is
  // the point: applying a seed must not re-open a merge the owner has settled.
  const next = structuredClone(current);
  const blocked = new Set(next.blocked.map((term) => term.toLowerCase()));
  const addedArtists: string[] = [];
  const addedAliases: Array<{ artist: string; alias: string }> = [];
  const skippedBlocked: string[] = [];

  const owner = (term: string) =>
    next.artists.find(
      (artist) =>
        artist.name.toLowerCase() === term.toLowerCase() ||
        artist.aliases.some((alias) => alias.toLowerCase() === term.toLowerCase()),
    );

  for (const seeded of seed.artists) {
    if (blocked.has(seeded.name.toLowerCase())) { skippedBlocked.push(seeded.name); continue; }
    if (!owner(seeded.name)) {
      next.artists.push({ name: seeded.name, aliases: [], studios: [] });
      addedArtists.push(seeded.name);
    }
    const target = owner(seeded.name);
    if (!target) continue;
    for (const alias of seeded.aliases) {
      if (blocked.has(alias.toLowerCase())) { skippedBlocked.push(alias); continue; }
      // Already present, here or on someone else: leave it either way.
      if (owner(alias)) continue;
      target.aliases.push(alias);
      addedAliases.push({ artist: target.name, alias });
    }
  }

  return {
    roster: next,
    addedArtists,
    addedAliases,
    skippedBlocked: [...new Set(skippedBlocked)],
    artistsBefore: current.artists.length,
    artistsAfter: next.artists.length,
  };
}

/**
 * Roster names that are also ordinary English words, with the evidence needed to
 * judge whether that matters: how often the word appears lower-case in the real
 * reviews versus capitalised.
 *
 * Reported rather than acted on. The old code silently required a capital for
 * every name on a hardcoded list, which cost Boo 2 of her 20 mentions while
 * earning nothing on Jade, Holly or Brook - none of which occur in lower case
 * at all. "will" is the case that justifies the switch existing: 59 lower-case
 * against 18 capitalised.
 */
export function ambiguousNames(roster: Roster, reviews: Array<{ text?: string }>) {
  const corpus = reviews.map((review) => review.text || "").join("\n");
  const out: Array<{ artist: string; lower: number; capitalised: number; requireCapital: boolean }> = [];
  for (const artist of roster.artists) {
    if (!AMBIGUOUS.has(artist.name.toLowerCase())) continue;
    const word = escapeRe(artist.name);
    const all = corpus.match(new RegExp(`\\b${word}\\b`, "gi")) || [];
    const capitalised = all.filter((hit) => /^\p{Lu}/u.test(hit)).length;
    out.push({
      artist: artist.name,
      lower: all.length - capitalised,
      capitalised,
      requireCapital: artist.requireCapital === true,
    });
  }
  return out.sort((a, b) => b.lower - a.lower);
}

/** Terms with no occurrence in any of these reviews, so they can never match. */
export function unevidencedTerms(roster: Roster, reviews: Array<{ text?: string }>) {
  const corpus = reviews.map((review) => review.text || "").join("\n");
  const dead: Array<{ term: string; artist: string; kind: "name" | "alias" }> = [];
  for (const artist of roster.artists) {
    const terms: Array<["name" | "alias", string]> = [["name", artist.name]];
    for (const alias of artist.aliases) terms.push(["alias", alias]);
    for (const [kind, term] of terms) {
      if (!new RegExp(`\\b${escapeRe(term)}\\b`, "i").test(corpus)) dead.push({ term, artist: artist.name, kind });
    }
  }
  return dead;
}

export function writeRoster(roster: Roster) {
  writeJson(file(), { ...roster, updatedAt: new Date().toISOString() });
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Dice-coefficient cut points for the two suggestion paths. Both were bare
 * numbers with no explanation, beside a comment quoting a score nobody had
 * measured. Measured now, on the pairs that actually matter here:
 *
 *   Izzy/Lizzy         0.86
 *   Holly/Molly        0.75   different people - must stay a suggestion
 *   Gemma/Jemma        0.75   different people
 *   Rianna/Rihanna     0.73   the same person
 *   Mollie/Molly, Federica/Frederick, Inka/Inks, Jade/Jada, Yumi/Rumi   all below 0.70
 *
 * So 0.70 is deliberately above nothing useful and below the closest genuine
 * false-friend pair; the looser 0.60 applies only where a NEW name is being
 * matched against an existing artist, because there the cost of a miss is a
 * split leaderboard row and the cost of a hit is one dismissed suggestion.
 *
 * Neither number decides anything on its own - both only ever produce a
 * suggestion a human confirms - which is why they are still constants rather
 * than settings. That is a judgement worth revisiting if the roster grows.
 */
const ALIAS_THRESHOLD = Number(process.env.ARTIST_ALIAS_THRESHOLD) || 0.6;
const DUPLICATE_THRESHOLD = Number(process.env.ARTIST_DUPLICATE_THRESHOLD) || 0.7;

/**
 * Every term that resolves to a canonical name, longest first so a longer alias
 * cannot be shadowed by a shorter one it contains.
 */
function lookupTerms(roster: Roster, studio?: string) {
  const terms: Array<{ term: string; canonical: string; requireCapital: boolean }> = [];
  for (const artist of roster.artists) {
    // An artist with no studios matches everywhere. One with studios only
    // matches reviews from those studios - which is how two people sharing a
    // name at different branches stay separate.
    if (studio && artist.studios.length && !artist.studios.some((s) => s.toLowerCase() === studio.toLowerCase())) continue;
    // The flag belongs to the artist, so every spelling of them inherits it.
    const requireCapital = artist.requireCapital === true;
    terms.push({ term: artist.name, canonical: artist.name, requireCapital });
    for (const alias of artist.aliases) terms.push({ term: alias, canonical: artist.name, requireCapital });
  }
  return terms.sort((a, b) => b.term.length - a.term.length);
}

/**
 * Canonical artist names named in this review, in roster order.
 *
 * Word-boundary anchored, so "studio" cannot match "Stu" and "reassuring" cannot
 * match a name inside it - the substring bug that once tagged 13 of 22 reviews
 * with the wrong topic. Possessives ("Izzy's") match because the apostrophe is a
 * boundary.
 */
export function matchArtists(text: string, roster: Roster = readRoster(), studio?: string): string[] {
  if (!text) return [];
  const blocked = new Set(roster.blocked.map((b) => b.toLowerCase()));
  const found = new Set<string>();

  // Omitting studio deliberately ignores scoping - used by the studio breakdown,
  // which has to see where a name appears before anyone decides how to scope it.
  for (const { term, canonical, requireCapital } of lookupTerms(roster, studio)) {
    if (blocked.has(term.toLowerCase())) continue;
    // Case-insensitive by default: customers write "izzy was lovely" and "thank
    // you boo" in lower case constantly, and a name is a name either way.
    //
    // The capitalisation requirement, where an artist has opted into it,
    // deliberately does not depend on how the OWNER typed the roster entry -
    // only on how the review is written. Matching the stored spelling verbatim
    // meant an entry saved as "rose" could never match "Rose was lovely", a
    // roster row scoring a permanent zero with no error shown.
    const pattern = new RegExp(`\\b${escapeRe(term)}\\b`, "gi");
    if (!requireCapital) {
      if (pattern.test(text)) found.add(canonical);
      continue;
    }
    for (const hit of text.matchAll(pattern)) {
      if (/^\p{Lu}/u.test(hit[0])) { found.add(canonical); break; }
    }
  }
  return [...found];
}

// --- discovery: propose names that are not on the roster yet -----------------

const PRE_TRIGGERS = [
  "with", "by", "from", "thanks to", "thank you to", "thankyou to",
  "shout out to", "shoutout to", "shout-out to", "ask for", "asked for",
  "served by", "pierced by", "seen by", "helped by", "recommend", "recommended",
];

/** Verbs a person is the subject of. Deliberately broad - this only suggests. */
const PERSON_VERBS = [
  // "are" was missing while is/was/were were all present. On the live corpus it
  // is the only route to "Mia and MariAnn are brilliant"; it also proposes You,
  // We and Germany, which is why those three joined the list below.
  "was", "is", "are", "were", "did", "does", "has", "had", "made", "makes", "guided",
  "helped", "looked", "explained", "talked", "pierced", "took", "kept", "put",
  "gave", "showed", "sorted", "recommended", "advised", "listened", "reassured",
  "answered", "checked", "changed", "fitted", "cleaned", "walked", "went", "came",
  "sat", "stayed", "managed", "handled", "dealt", "spoke", "knew", "suggested",
  "offered", "noticed", "understood", "greeted", "welcomed", "calmed", "eased",
];

/**
 * A staff first name as it appears in a review.
 *
 * The optional second half is not speculative - both forms occur in the live
 * corpus and the bare `[A-Z][a-z]{1,14}` bound got both wrong. "Hannah and
 * Mary-Ann made my daughter feel completely at ease" (Oxford Street) proposed
 * "Ann", a fragment of a real name, and "Mia and MariAnn are brilliant"
 * (Liverpool) proposed nothing at all - so one person was invisible at one
 * branch and misspelt at the other, and no threshold could surface her.
 *
 * Apostrophe forms (O'Brien) are deliberately NOT covered: none occur in this
 * corpus, and the possessive rule below needs "Izzy's" to yield "Izzy". Adding
 * a case the data does not contain is how the fabricated aliases got here.
 */
const NAME = "[A-Z][a-z]{1,14}(?:-?[A-Z][a-z]{1,14})?";

/**
 * Makes each word's first letter case-insensitive without an /i flag. The flag
 * would apply to the whole pattern and defeat NAME's [A-Z] requirement, which
 * made discovery propose "me", "start", "and" and "to" as staff.
 */
const looseCase = (phrase: string) =>
  phrase
    .split(" ")
    .map((word) => (/^[a-z]/.test(word) ? `[${word[0].toUpperCase()}${word[0]}]${escapeRe(word.slice(1))}` : escapeRe(word)))
    .join("\\s+");

/**
 * Candidate names in one review, with no roster filtering applied. Exported for
 * the self-check so the grammar can be pinned independently of the roster.
 */
/**
 * The words in a set of branch names, for candidateNames to refuse.
 *
 * Takes names rather than reading settings, so this module stays free of the
 * volume: candidateNames runs per review, and the self-check exercises it with
 * DATA_DIR pointed at a temp directory.
 */
export function branchWords(branchNames: Iterable<string>): Set<string> {
  const words = new Set<string>();
  for (const name of branchNames) {
    for (const word of String(name).toLowerCase().split(/[^a-z']+/i)) {
      if (word.length > 2) words.add(word);
    }
  }
  return words;
}

export function candidateNames(text: string, extraNeverNames?: Iterable<string>): string[] {
  // NEVER_AN_ARTIST hardcodes the five original branches and their towns. A
  // studio added from Settings brings its own words - its town, its street -
  // and without these they would be proposed as members of staff.
  const never = extraNeverNames ? new Set([...NEVER_AN_ARTIST, ...extraNeverNames]) : NEVER_AN_ARTIST;
  if (!text) return [];
  const out = new Set<string>();
  const add = (raw: string | undefined, index: number) => {
    if (!raw) return;
    const lower = raw.toLowerCase();
    if (never.has(lower)) return;
    // A pronoun or auxiliary is not a person, whatever the grammar saw.
    if (FUNCTION_WORDS.has(lower)) return;
    // Compound forms have to be screened segment by segment, or "Thank-you"
    // slips past a list that already contains "thank".
    if (lower.split(/[-]/).some((part) => never.has(part) || FUNCTION_WORDS.has(part))) return;
    // "John Lewis", "Oxford Street": a capitalised word followed by another is a
    // full name or a brand, not a staff first name.
    const after = text.slice(index + raw.length).match(/^\s+([A-Z][a-z]+)/);
    if (after && !PERSON_VERBS.includes(after[1].toLowerCase())) return;
    // "at John", "in Liverpool": place context, not a person.
    const before = text.slice(0, index).match(/\b(at|in|inside|near|to the|from the)\s+$/i);
    if (before) return;
    out.add(raw);
  };

  const pre = new RegExp(`\\b(?:${PRE_TRIGGERS.map(looseCase).join("|")})\\s+(${NAME})`, "g");
  for (const m of text.matchAll(pre)) add(m[1], m.index! + m[0].length - m[1].length);

  const verb = new RegExp(`\\b(${NAME})\\s+(?:${PERSON_VERBS.join("|")})\\b`, "g");
  for (const m of text.matchAll(verb)) add(m[1], m.index!);

  const possessive = new RegExp(`\\b(${NAME})'s\\b`, "g");
  for (const m of text.matchAll(possessive)) add(m[1], m.index!);

  const role = new RegExp(`\\b(${NAME})\\s+(?:[Tt]he\\s+)?(?:[Pp]iercer|[Aa]rtist|[Tt]echnician)\\b`, "g");
  for (const m of text.matchAll(role)) add(m[1], m.index!);

  return [...out];
}

/** One review that proposed this name, trimmed to the sentence around it. */
export type SuggestionReview = { author: string; studio: string; date: string; excerpt: string };

export type Suggestion = { name: string; count: number; studios: string[]; reviews: SuggestionReview[] };

/** How many example reviews to carry per suggestion. Enough to judge, not a dump. */
const EXAMPLES_PER_SUGGESTION = 6;

/**
 * A window of text around the first mention, so the reason a name was proposed is
 * visible without shipping the whole review.
 */
export function excerptAround(text: string, name: string, radius = 90) {
  // The boundary escapes are DOUBLED on purpose. Written as a single \b
  // inside a template literal they are the U+0008 backspace character, not a
  // word boundary, so this searched every review for a control character,
  // always got -1, and always fell back to the review's first 180 characters.
  // The owner was confirming staff against excerpts that need not contain the
  // proposed name - fabricated evidence in the one place built to show evidence.
  const at = text.search(new RegExp(`\\b${escapeRe(name)}\\b`, "i"));
  // Return nothing rather than an unrelated slice that reads like proof.
  if (at < 0) return "";
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + name.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

/**
 * Names the grammar proposes that are not already on the roster or blocked.
 * Requires two independent reviews before suggesting, which drops one-off
 * mis-parses without needing a smarter grammar.
 */
export function discoverArtists(
  reviews: Array<{ text: string; studio: string; author?: string; date?: string }>,
  roster: Roster = readRoster(),
  minCount = 2,
): Suggestion[] {
  // Every studio the corpus mentions, so a branch the owner added has its own
  // words refused as candidate names without this module reading the volume.
  const corpusBranchWords = branchWords(new Set(reviews.map((review) => review.studio)));
  const known = new Set<string>();
  for (const artist of roster.artists) {
    known.add(artist.name.toLowerCase());
    for (const alias of artist.aliases) known.add(alias.toLowerCase());
  }
  for (const blocked of roster.blocked) known.add(blocked.toLowerCase());

  const tally = new Map<string, { count: number; studios: Set<string>; reviews: SuggestionReview[] }>();
  for (const review of reviews) {
    for (const name of candidateNames(review.text || "", corpusBranchWords)) {
      if (known.has(name.toLowerCase())) continue;
      const entry = tally.get(name) || { count: 0, studios: new Set<string>(), reviews: [] };
      entry.count += 1;
      entry.studios.add(review.studio);
      // count keeps rising past the cap so "6x" stays honest while only a few
      // examples travel to the client.
      if (entry.reviews.length < EXAMPLES_PER_SUGGESTION) {
        entry.reviews.push({
          author: review.author || "Google reviewer",
          studio: review.studio,
          date: review.date || "",
          excerpt: excerptAround(review.text || "", name),
        });
      }
      tally.set(name, entry);
    }
  }

  return [...tally.entries()]
    .filter(([, e]) => e.count >= minCount)
    .map(([name, e]) => ({ name, count: e.count, studios: [...e.studios], reviews: e.reviews }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Where each rostered artist's name actually appears, ignoring current scoping.
 *
 * This is evidence for the operator, not a rule. A name at two studios might be
 * one artist covering both or two people sharing a first name, and nothing in a
 * Google review distinguishes those - so the counts are shown and the decision
 * is left alone.
 */
export function studioBreakdown(
  reviews: Array<{ text: string; studio: string }>,
  roster: Roster = readRoster(),
) {
  const perArtist = new Map<string, Map<string, number>>();
  for (const review of reviews) {
    // No studio argument: scoping is deliberately ignored here.
    for (const name of matchArtists(review.text || "", roster, undefined)) {
      const studios = perArtist.get(name) || new Map<string, number>();
      studios.set(review.studio, (studios.get(review.studio) || 0) + 1);
      perArtist.set(name, studios);
    }
  }
  return roster.artists.map((artist) => {
    const studios = [...(perArtist.get(artist.name) || new Map<string, number>()).entries()]
      .map(([studio, count]) => ({ studio, count }))
      .sort((a, b) => b.count - a.count);
    return {
      name: artist.name,
      scoped: artist.studios,
      studios,
      // A hint only. Two studios can mean one artist covering both, or two
      // people - the operator decides, and the default stays unscoped.
      multiStudio: studios.length > 1,
    };
  });
}

/**
 * Suggested names that look like a variant of someone already on the roster -
 * "Rhianna" for Rianna, "Federila" for Federica. Offered as an alias merge rather
 * than a new artist, which is what stops one person fragmenting the leaderboard.
 */
/**
 * Which existing artist a proposed name most likely belongs to.
 *
 * Two things here were wrong, and both showed up on the live roster as
 * "Rok looks like Brooke" - when Rok is Rokas's own nickname.
 *
 * First, ties were broken by roster order. `similarity > best.similarity` is
 * strict, so the earliest artist at the maximum won and nothing could displace
 * it. "Rok" scores 0.67 against both "Rokas" and "Brook" (Brooke's alias), so
 * the answer depended purely on which happened to be stored first - the same
 * input gave a different answer after a reorder. Ties are now broken on
 * evidence: a prefix relationship first, because a truncation like Rok/Rokas is
 * the commonest real misspelling and shares no prefix with Brook; then the
 * smaller length gap; then alphabetically, so the result is at least stable.
 *
 * Second, the matched STRING was thrown away and only the artist reported. The
 * owner was told "looks like Brooke" when the thing that matched was the alias
 * "Brook" - asked to judge a suggestion without being shown its basis, which is
 * the same defect the excerpt bug had. `via` now carries the term that matched.
 */
export function aliasSuggestions(suggestions: Suggestion[], roster: Roster = readRoster()) {
  const out: Array<{ candidate: string; artist: string; via: string; similarity: number; count: number; reviews: SuggestionReview[] }> = [];
  for (const suggestion of suggestions) {
    const candidate = suggestion.name.toLowerCase();
    let best: { artist: string; term: string; similarity: number } | null = null;
    for (const artist of roster.artists) {
      for (const term of [artist.name, ...artist.aliases]) {
        const lower = term.toLowerCase();
        const similarity = ratio(candidate, lower);
        if (!best) { best = { artist: artist.name, term, similarity }; continue; }
        if (similarity > best.similarity) { best = { artist: artist.name, term, similarity }; continue; }
        if (similarity < best.similarity) continue;

        // Equal score: decide on evidence rather than storage order.
        //
        // Shared opening characters first, because a misspelling nearly always
        // preserves the start of a name. Found by looking at the rendered
        // panel: "Rihanna" scores 0.73 against BOTH "Hannah" and "Rianna" -
        // same bigram overlap, same length gap, neither a prefix - so the
        // earlier tie-break fell through to alphabetical and offered Hannah.
        // Rihanna shares "ri" with Rianna and nothing at all with Hannah.
        const bestLower = best.term.toLowerCase();
        const shared = (a: string, b: string) => {
          let n = 0;
          while (n < a.length && n < b.length && a[n] === b[n]) n++;
          return n;
        };
        const run = shared(candidate, lower);
        const bestRun = shared(candidate, bestLower);
        if (run !== bestRun) {
          if (run > bestRun) best = { artist: artist.name, term, similarity };
          continue;
        }
        const gap = Math.abs(lower.length - candidate.length);
        const bestGap = Math.abs(bestLower.length - candidate.length);
        if (gap !== bestGap) {
          if (gap < bestGap) best = { artist: artist.name, term, similarity };
          continue;
        }
        // Fully tied on evidence: pick alphabetically so the answer is at least
        // reproducible, and never a function of insertion order.
        if (lower < bestLower) best = { artist: artist.name, term, similarity };
      }
    }
    if (best && best.similarity >= ALIAS_THRESHOLD) {
      out.push({
        candidate: suggestion.name,
        artist: best.artist,
        via: best.term,
        similarity: Math.round(best.similarity * 100) / 100,
        count: suggestion.count,
        reviews: suggestion.reviews,
      });
    }
  }
  // Stable order: strongest first, then alphabetical, so two identical rosters
  // always render the same list.
  return out.sort((a, b) => b.similarity - a.similarity || a.candidate.localeCompare(b.candidate));
}

/**
 * Roster entries similar enough to be the same person. Suggestion only: Holly and
 * Molly score 0.75 at the same studio and are different people, so identity is
 * never inferred from similarity alone.
 */
export function duplicateSuggestions(roster: Roster = readRoster()) {
  const names = roster.artists.map((a) => a.name);
  // A pair the owner has already judged to be two people is not a question any
  // more. Recomputing similarity every read meant Holly/Molly came back on
  // every load, forever, with no way to dismiss it.
  const settled = new Set(roster.distinctPairs);
  const pairs: Array<{ a: string; b: string; similarity: number }> = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (settled.has(pairKey(names[i], names[j]))) continue;
      const similarity = ratio(names[i].toLowerCase(), names[j].toLowerCase());
      if (similarity >= DUPLICATE_THRESHOLD) pairs.push({ a: names[i], b: names[j], similarity: Math.round(similarity * 100) / 100 });
    }
  }
  return pairs.sort((x, y) => y.similarity - x.similarity || a11(x, y));
}

/** Stable ordering for equal scores, so the list does not reshuffle on reload. */
function a11(x: { a: string; b: string }, y: { a: string; b: string }) {
  return `${x.a}/${x.b}`.localeCompare(`${y.a}/${y.b}`);
}

/**
 * Pairs the owner has confirmed are different people, with both names still on
 * the roster. Shown so the decision is visible and reversible - a permanent
 * choice with no way back is how `blocked` would have gone wrong too.
 */
export function confirmedDistinct(roster: Roster = readRoster()) {
  const byKey = new Map<string, string>();
  for (const artist of roster.artists) byKey.set(artist.name.toLowerCase(), artist.name);
  const out: Array<{ a: string; b: string; key: string }> = [];
  for (const key of roster.distinctPairs) {
    const [left, right] = key.split("|");
    const a = byKey.get(left);
    const b = byKey.get(right);
    // Both must still exist. One removed or merged away makes the decision moot,
    // and showing it would invite the owner to "undo" something already gone.
    if (a && b) out.push({ a, b, key });
  }
  return out.sort((x, y) => `${x.a}/${x.b}`.localeCompare(`${y.a}/${y.b}`));
}

/** Dice coefficient over character bigrams - enough to rank near-spellings. */
function ratio(a: string, b: string) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) || 0) + 1);
    }
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) || 0);
  return (2 * shared) / (a.length - 1 + b.length - 1);
}
