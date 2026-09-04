import type { StoredReview } from "./store";

/**
 * What the studio's own replies actually look like.
 *
 * The suggestions have to sound like Tish Lyon, not like a model's idea of a
 * business reply, so the house voice is measured from the real replies rather
 * than described by hand. Everything here is counted from the corpus; nothing
 * is asserted about how the studio "should" write.
 *
 * With no replies stored the sample size is 0 and every rate is null. The
 * caller is expected to say so rather than quietly invent a voice - see the
 * route, which puts the sample size in its response.
 */

export type ReplyExample = { rating: number; review: string; reply: string };

export type ReplyStyle = {
  /** How many stored replies this was measured from. 0 means "we know nothing yet". */
  sampleSize: number;
  /** Real reply pairs, closest in rating to the one being drafted. */
  examples: ReplyExample[];
  /** Null rather than 0 when there is nothing to measure - an unknown is not a zero. */
  medianWords: number | null;
  opensWithThanksRate: number | null;
  namesReviewerRate: number | null;
  namesArtistRate: number | null;
  emojiRate: number | null;
  exclamationRate: number | null;
  signsOffRate: number | null;
};

const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

/** Share of a list that satisfies a test, or null when the list is empty. */
function shareOf<T>(list: T[], test: (item: T) => boolean): number | null {
  if (!list.length) return null;
  return Number((list.filter(test).length / list.length).toFixed(2));
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whole-word, case-insensitive.
 *
 * The doubled backslash is deliberate: inside a template literal a single one
 * is U+0008, the backspace character, not a word boundary. That exact mistake
 * shipped once in this codebase and made an evidence panel quote excerpts that
 * did not contain the name being proposed.
 */
const mentions = (haystack: string, needle: string) =>
  new RegExp(`\\b${escapeRe(needle)}\\b`, "i").test(haystack);

/** Emoji, not any non-ASCII: a curly apostrophe is not an emoji. */
const EMOJI = /\p{Extended_Pictographic}/u;
/** A closing line that names the business or the team, on its own last line. */
const SIGN_OFF = /\n[^\n]{0,60}(team|tish lyon|tl)[!.]?\s*$/i;

export function replyStyle(reviews: StoredReview[], forRating?: number, limit = 6): ReplyStyle {
  const replied = reviews.filter((review) => review.replyText && review.replyText.trim());
  const texts = replied.map((review) => review.replyText as string);

  // Examples are picked by how close their rating is to the one being drafted,
  // because a reply to one star and a reply to five are different documents.
  // Ties break towards the longer reply, which carries more of the voice.
  const ranked = [...replied].sort((a, b) => {
    const target = forRating ?? a.rating;
    const byRating = Math.abs(a.rating - target) - Math.abs(b.rating - target);
    if (byRating !== 0) return byRating;
    return (b.replyText || "").length - (a.replyText || "").length;
  });

  return {
    sampleSize: replied.length,
    examples: ranked.slice(0, limit).map((review) => ({
      rating: review.rating,
      review: review.text,
      reply: review.replyText as string,
    })),
    medianWords: median(texts.map(countWords)),
    opensWithThanksRate: shareOf(texts, (reply) => /^\s*(thank|thanks|thankyou)/i.test(reply)),
    namesReviewerRate: shareOf(replied, (review) => {
      const first = review.author.trim().split(/\s+/)[0] || "";
      return first.length > 2 && mentions(review.replyText as string, first);
    }),
    // Only reviews that name a piercer can answer "do they name them back", so
    // reviews naming nobody are excluded rather than counted as a failure.
    namesArtistRate: shareOf(
      replied.filter((review) => (review.artists || []).length > 0),
      (review) => (review.artists || []).some((name) => mentions(review.replyText as string, name)),
    ),
    emojiRate: shareOf(texts, (reply) => EMOJI.test(reply)),
    exclamationRate: shareOf(texts, (reply) => reply.includes("!")),
    signsOffRate: shareOf(texts, (reply) => SIGN_OFF.test(reply)),
  };
}

/**
 * The style half of the prompt, written from the measurements above.
 *
 * Only rules the corpus supports are emitted: a rate near 0 becomes "do not",
 * near 1 becomes "always", and anything in between is left unsaid rather than
 * turned into a coin flip the model would apply inconsistently.
 */
export function styleBrief(style: ReplyStyle): string {
  if (!style.sampleSize) {
    return [
      "No previous replies from this studio are stored yet, so there is no house voice to copy.",
      "Write plainly and warmly, in British English, first person plural (we), with no marketing language.",
    ].join(" ");
  }

  const lines: string[] = [
    `Measured from ${style.sampleSize} real ${style.sampleSize === 1 ? "reply" : "replies"} by this studio:`,
  ];
  if (style.medianWords !== null) lines.push(`- Typical length is about ${style.medianWords} words. Stay close to it.`);

  const always = (value: number | null) => value !== null && value >= 0.7;
  const never = (value: number | null) => value !== null && value <= 0.2;

  if (always(style.opensWithThanksRate)) lines.push("- They almost always open by thanking the reviewer.");
  if (never(style.opensWithThanksRate)) lines.push("- They do not open by thanking the reviewer.");
  if (always(style.namesReviewerRate)) lines.push("- They address the reviewer by first name.");
  if (never(style.namesReviewerRate)) lines.push("- They do not use the reviewer's name.");
  if (always(style.namesArtistRate)) lines.push("- When a piercer is named in the review, they name them back.");
  if (never(style.namesArtistRate)) lines.push("- They do not name the piercer, even when the review does.");
  if (always(style.emojiRate)) lines.push("- They use emoji.");
  if (never(style.emojiRate)) lines.push("- They never use emoji.");
  if (never(style.exclamationRate)) lines.push("- They avoid exclamation marks.");
  if (always(style.signsOffRate)) lines.push("- They close with a short sign-off naming the team or studio.");
  if (never(style.signsOffRate)) lines.push("- They do not add a sign-off line.");

  lines.push("Copy the register and rhythm of the examples. Do not copy their sentences.");
  return lines.join("\n");
}
