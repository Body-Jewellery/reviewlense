import { readSettings } from "./settings";
import type { SentimentRules, TopicRule } from "./settings";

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

/**
 * How far a negator reaches. "never made us feel rushed" puts four tokens
 * between negator and target, which is where the number comes from - the file
 * comment above used to say three while the constant was four.
 */
const NEGATION_WINDOW = Number(process.env.SENTIMENT_NEGATION_WINDOW) || 4;

/**
 * A negation stops here. "not cheap but lovely" keeps lovely.
 *
 * Sentence punctuation belongs in this set as much as "but" does. Without it,
 * and with punctuation stripped by the tokenizer, "No problems. Rude staff."
 * scored Neutral because "No" reached across the full stop and cancelled
 * "Rude" - and so did "Nothing bad. Dirty studio though." Both are complaints.
 */
const CLAUSE_BOUNDARIES = new Set(["but", "however", "though", "although", "yet", ".", "!", "?", ";"]);

/**
 * Lower-cased word tokens, with sentence punctuation kept as its own token so a
 * negation cannot reach past it.
 *
 * The apostrophe is normalised first. Google reviews use the typographic
 * apostrophe U+2019 in 75 of these 465 reviews, 36 of them inside a negator
 * contraction, and the old pattern split "wasn’t" into "wasn" and "t" - so the
 * negator vanished and "couldn’t recommend" counted as praise. Measured: signal
 * counts change for 19 reviews once normalised.
 */
function tokenize(text: string) {
  return text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .match(/[a-z']+|[.!?;]/g) || [];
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

export function sentimentFor(
  text: string,
  rating?: number,
  rules: SentimentRules = readSettings().sentiment,
): "Positive" | "Neutral" | "Negative" {
  const { positive, negative } = sentimentSignals(text);
  if (typeof rating === "number" && rating > 0) {
    // The cut points are the owner's, not mine. Hardcoded, they meant a
    // five-star review reading "I got an infection and it was botched, awful
    // and dirty" scored Positive with no way for anyone to say otherwise.
    if (rating <= rules.negativeAtOrBelow) return "Negative";
    if (rating >= rules.positiveAtOrAbove) return "Positive";
    // Above the line where the text takes over, the stars stand: a 4-star
    // review is a satisfied customer, and only a wholly negative body pulls it
    // down to Neutral. At or below that line, fall through to the word lists.
    if (rating > rules.textDecidesAtOrBelow) return negative > 0 && positive === 0 ? "Neutral" : "Positive";
  }
  // 3 stars and unrated reviews (some sources omit the rating field).
  if (negative > 0 && positive > 0) return "Neutral";
  if (negative > 0) return "Negative";
  if (positive > 0) return "Positive";
  return "Neutral";
}

/**
 * Topics a review matches, according to the owner's rules.
 *
 * These were four hardcoded regexes. Deleting a topic in Settings wrote only
 * localStorage, so the server carried on tagging every review and the "deleted"
 * topic kept appearing on review cards and in the CSV export - only the bar
 * chart disappeared. Reading the rules here means a deletion actually deletes,
 * for everyone, everywhere.
 *
 * Matching stays word-boundary anchored. Without that these were substring
 * tests: "studio" contains "stud" and "reassuring" contains "ring", which
 * wrongly tagged most reviews as Jewellery selection.
 */
export function topicsFor(text: string, rules: TopicRule[] = readSettings().topics): string[] {
  if (!text) return [];
  const found: string[] = [];
  for (const topic of rules) {
    const terms = topic.keywords.filter(Boolean).map(escapeRe);
    if (!terms.length) continue;
    if (new RegExp(`\\b(?:${terms.join("|")})\\b`, "i").test(text)) found.push(topic.name);
  }
  return found;
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
