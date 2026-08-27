/**
 * Deterministic, negation-aware sentiment scoring. No model, no API: the volume
 * (hundreds of reviews) does not justify one, and this stays testable.
 *
 * Refinements over the old single-regex version:
 * - negation window: a sentiment word preceded within three tokens by a negator
 *   ("wasn't painful", "never felt rushed", "in no way a bad experience") is
 *   dropped instead of counted.
 * - expanded lexicons, still word-boundary exact via tokenization.
 * - the star rating stays the strongest signal where present: it is the
 *   reviewer's own verdict. Text decides only mid ratings and unrated reviews.
 */

const NEGATIVE_WORDS = new Set([
  "bad", "worst", "terrible", "awful", "dreadful", "horrible", "horrendous", "appalling",
  "unhappy", "disappointed", "disappointing", "disappointment", "rude", "poor", "unprofessional",
  "waited", "wait", "late", "slow", "painful", "infected", "infection", "refund", "waste",
  "expensive", "overpriced", "crowded", "rush", "rushed", "ignored", "dismissive", "condescending",
  "patronizing", "patronising", "avoid", "unhelpful", "dirty", "unhygienic", "botched",
  "crooked", "uneven", "regret", "shocking", "disgusting", "useless", "scam", "ripoff",
]);
// "never" must not appear above: it is a negator ("never felt rushed"), and a
// token in both sets would count the negation itself as a complaint.

const POSITIVE_WORDS = new Set([
  "amazing", "excellent", "incredible", "lovely", "great", "clean", "professional", "friendly",
  "beautiful", "spotless", "immaculate", "calm", "kind", "gentle", "gorgeous", "stunning",
  "perfect", "brilliant", "talented", "reassuring", "precise", "comfortable", "happy", "love",
  "loved", "best", "fantastic", "wonderful", "outstanding", "superb", "exceptional", "welcoming",
  "patient", "thorough", "knowledgeable", "helpful", "attentive", "painless", "recommend",
  "recommended", "delighted", "pleased", "impressed", "flawless", "faultless",
]);

/** Words that invert or cancel a sentiment word appearing shortly after them. */
const NEGATORS = new Set([
  "not", "no", "never", "none", "hardly", "barely", "scarcely", "without",
  "wasn't", "wasnt", "isn't", "isnt", "aren't", "arent", "weren't", "werent",
  "didn't", "didnt", "don't", "dont", "doesn't", "doesnt", "couldn't", "couldnt",
  "can't", "cant", "cannot", "won't", "wont", "wouldn't", "wouldnt", "nothing",
]);

/** "never made us feel rushed" puts four tokens between negator and target. */
const NEGATION_WINDOW = 4;

/** A clause boundary ends a negation's reach: "not cheap but lovely" keeps lovely. */
const CLAUSE_BOUNDARIES = new Set(["but", "however", "though", "although", "yet"]);

function tokenize(text: string) {
  return text.toLowerCase().match(/[a-z']+/g) || [];
}

/** Counts positive and negative terms, dropping any inside a negation window. */
export function sentimentSignals(text: string) {
  const tokens = tokenize(text);
  let positive = 0;
  let negative = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const isPositive = POSITIVE_WORDS.has(token);
    const isNegative = NEGATIVE_WORDS.has(token);
    if (!isPositive && !isNegative) continue;
    let negated = false;
    for (let back = 1; back <= NEGATION_WINDOW && index - back >= 0; back++) {
      const previous = tokens[index - back];
      if (CLAUSE_BOUNDARIES.has(previous)) break;
      if (NEGATORS.has(previous)) { negated = true; break; }
    }
    if (negated) continue;
    if (isPositive) positive++;
    else negative++;
  }
  return { positive, negative };
}

export function sentimentFor(text: string, rating?: number): "Positive" | "Neutral" | "Negative" {
  const { positive, negative } = sentimentSignals(text);
  if (typeof rating === "number" && rating > 0) {
    if (rating <= 2) return "Negative";
    // A 5-star rating is the reviewer's own verdict; trust it over the word lists.
    if (rating >= 5) return "Positive";
    // 4 stars is still a good review; only an all-negative body pulls it to Neutral.
    if (rating === 4) return negative > 0 && positive === 0 ? "Neutral" : "Positive";
    // 3 stars: the text decides.
  }
  // 3 stars and unrated reviews (some sources omit the rating field).
  if (negative > 0 && positive > 0) return "Neutral";
  if (negative > 0) return "Negative";
  if (positive > 0) return "Positive";
  return "Neutral";
}

/**
 * Word-boundary anchored via tokenization-equivalent regexes. Without \b these
 * were substring matches: "studio" contains "stud" and "reassuring" contains
 * "ring", so most reviews were wrongly tagged Jewellery selection.
 */
const TOPIC_PATTERNS: Array<[RegExp, string]> = [
  [/\b(clean|cleanliness|hygiene|hygienic|sterile|sterilised|sterilized|safe|safety|spotless|immaculate)\b/, "Hygiene & safety"],
  [/\b(aftercare|heal|heals|healed|healing)\b/, "Aftercare"],
  [/\b(jewell?ery|gold|silver|titanium|rings?|studs?|earrings?|hoops?)\b/, "Jewellery selection"],
  [/\b(artist|artists|piercer|piercers|pierced|piercing|piercings|staff|team|therapist)\b/, "Artist experience"],
];

export function topicsFor(text: string): string[] {
  const lower = text.toLowerCase();
  return TOPIC_PATTERNS.filter(([pattern]) => pattern.test(lower)).map(([, topic]) => topic);
}

/** Case-insensitive whole-word match for user-defined topics with no built-in pattern. */
export function matchesCustomTopic(text: string, topic: string) {
  const escaped = topic.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return false;
  return new RegExp(`\\b${escaped.replace(/\s+/g, "\\s+")}\\b`, "i").test(text);
}
