import type { StoredReview } from "./store";

/**
 * What the studio's own replies actually look like.
 *
 * The suggestions have to sound like Tish Lyon, not like a model's idea of a
 * business reply, so the house voice is measured from the real replies rather
 * than described by hand. Everything here is counted from the corpus; nothing
 * is asserted about how the studio "should" write.
 *
 * Calibrated against 303 real replies. Three things that first pass got wrong,
 * kept here as the reason the measurements are shaped the way they are:
 *
 * - Thanks was tested at the very start of the reply and scored 0%, because the
 *   greeting is always its own line. Measured after the greeting it is 97%. The
 *   brief would otherwise have told the model NOT to thank the reviewer.
 * - The sign-off was tested against one wording and scored 48%. The studio
 *   actually uses two, "Team Tish" and "Tish Team", near enough half each - so
 *   the real rate is 98% and the exact wordings have to be handed over rather
 *   than described, or the model invents "The Team".
 * - Nothing extracted the support address the studio gives unhappy reviewers.
 *   A model asked to "invite them to continue privately" with no address will
 *   either omit it or make one up.
 */

export type ReplyExample = { rating: number; review: string; reply: string };

export type ReplyStyle = {
  /** How many stored replies this was measured from. 0 means "we know nothing yet". */
  sampleSize: number;
  /** Real reply pairs, closest in rating to the one being drafted. */
  examples: ReplyExample[];
  /** Null rather than 0 when there is nothing to measure - an unknown is not a zero. */
  medianWords: number | null;
  medianParagraphs: number | null;
  greetsOnOwnLineRate: number | null;
  thanksEarlyRate: number | null;
  namesReviewerRate: number | null;
  namesArtistRate: number | null;
  namesStudioRate: number | null;
  emojiRate: number | null;
  exclamationRate: number | null;
  signsOffRate: number | null;
  /** The literal sign-offs in use, commonest first, so the model copies rather than invents. */
  signOffs: string[];
  /** Addresses the studio itself gives out, commonest first. Never invented. */
  contactAddresses: string[];
};

const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const countParagraphs = (text: string) => text.trim().split(/\n\s*\n/).filter((part) => part.trim()).length;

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
const GREETING_LINE = /^(hi|hello|hey|good morning|good afternoon)\b[^\n]{0,40}\n/i;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;

/** The last non-blank line, which is where a sign-off lives if there is one. */
const lastLine = (reply: string) => {
  const lines = reply.trim().split(/\n/).map((line) => line.trim()).filter(Boolean);
  return lines[lines.length - 1] || "";
};

/**
 * A sign-off is a short closing line, not a sentence.
 *
 * Length-capped and comma-free so "Tish Team" counts and "We hope to see you
 * again soon, and thank you for choosing us" does not.
 */
const isSignOff = (line: string) => line.length <= 28 && !/[,.?]$/.test(line) && /\b(team|tish)\b/i.test(line);

/** Commonest first, so the caller can offer the studio's own wordings. */
function tally(values: string[], limit: number) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value]) => value);
}

export function replyStyle(reviews: StoredReview[], forRating?: number, limit = 6): ReplyStyle {
  const replied = reviews.filter((review) => review.replyText && review.replyText.trim());
  const texts = replied.map((review) => (review.replyText as string).trim());

  // Examples are picked by how close their rating is to the one being drafted,
  // because a reply to one star and a reply to five are different documents.
  // Ties break towards the longer reply, which carries more of the voice.
  const ranked = [...replied].sort((a, b) => {
    const target = forRating ?? a.rating;
    const byRating = Math.abs(a.rating - target) - Math.abs(b.rating - target);
    if (byRating !== 0) return byRating;
    return (b.replyText || "").length - (a.replyText || "").length;
  });

  const signOffLines = texts.map(lastLine).filter(isSignOff);

  return {
    sampleSize: replied.length,
    examples: ranked.slice(0, limit).map((review) => ({
      rating: review.rating,
      review: review.text,
      reply: review.replyText as string,
    })),
    medianWords: median(texts.map(countWords)),
    medianParagraphs: median(texts.map(countParagraphs)),
    greetsOnOwnLineRate: shareOf(texts, (reply) => GREETING_LINE.test(reply)),
    // After the greeting line, not from the very start. See the note at the top.
    thanksEarlyRate: shareOf(texts, (reply) => {
      const body = reply.replace(GREETING_LINE, "");
      const opening = body.split(/(?<=[.!?])\s/).slice(0, 2).join(" ");
      return /\b(thank|thanks)\b/i.test(opening);
    }),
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
    namesStudioRate: shareOf(texts, (reply) => /our .{0,24}(studio|centre|store)/i.test(reply)),
    emojiRate: shareOf(texts, (reply) => EMOJI.test(reply)),
    exclamationRate: shareOf(texts, (reply) => reply.includes("!")),
    signsOffRate: shareOf(texts, (reply) => isSignOff(lastLine(reply))),
    signOffs: tally(signOffLines, 3),
    // Trailing sentence punctuation is part of the sentence, not the address:
    // without this strip, "support@tishlyon.com." tallies as a second address.
    contactAddresses: tally(
      texts.flatMap((reply) => (reply.match(EMAIL) || []).map((address) => address.replace(/[.,;:]+$/, "").toLowerCase())),
      2,
    ),
  };
}

/**
 * The style half of the prompt, written from the measurements above.
 *
 * Only rules the corpus supports are emitted: a rate near 0 becomes "do not",
 * near 1 becomes "always", and anything in between is left unsaid rather than
 * turned into a coin flip the model would apply inconsistently.
 */
export function styleBrief(style: ReplyStyle, signOff?: string): string {
  if (!style.sampleSize) {
    return [
      "No previous replies from this studio are stored yet, so there is no house voice to copy.",
      "Write plainly and warmly, in British English, first person plural (we), with no marketing language.",
    ].join(" ");
  }

  const always = (value: number | null) => value !== null && value >= 0.7;
  const never = (value: number | null) => value !== null && value <= 0.2;

  const lines: string[] = [
    `Measured from ${style.sampleSize} real ${style.sampleSize === 1 ? "reply" : "replies"} by this studio:`,
  ];

  if (style.medianWords !== null) lines.push(`- Length: about ${style.medianWords} words. Stay close to it.`);
  if (style.medianParagraphs !== null && style.medianParagraphs > 1) {
    lines.push(`- Shape: about ${style.medianParagraphs} short paragraphs, one blank line between each. Not one block.`);
  }
  if (always(style.greetsOnOwnLineRate)) {
    lines.push('- Open with a greeting on its own line, then a blank line: "Hi <first name>," or "Hello," when there is no usable name.');
  }
  if (always(style.thanksEarlyRate)) lines.push("- Thank them for the review in the first sentence after the greeting.");
  if (always(style.namesReviewerRate)) lines.push("- Use the reviewer's first name in the greeting.");
  if (never(style.namesReviewerRate)) lines.push("- Do not use the reviewer's name.");
  if (always(style.namesArtistRate)) lines.push("- When the review names a piercer, name them back and say their words will be passed on.");
  if (never(style.namesArtistRate)) lines.push("- Do not name the piercer, even when the review does.");
  if (always(style.namesStudioRate)) lines.push("- Refer to the branch as 'our <branch> studio'.");
  if (always(style.exclamationRate)) lines.push("- Exclamation marks are normal here. Warm, not restrained.");
  if (never(style.exclamationRate)) lines.push("- Avoid exclamation marks.");
  if (always(style.emojiRate)) lines.push("- Use emoji.");
  if (never(style.emojiRate)) lines.push("- Never use emoji.");
  const pinned = (signOff || "").trim();
  if (pinned) {
    // One wording, and said twice on purpose. Roughly half the examples below
    // close on the other one, and a few-shot example beats an instruction
    // unless the instruction contradicts it explicitly.
    lines.push(`- Close on its own final line with exactly "${pinned}". Nothing after it.`);
    lines.push(`- Some examples below close on a different wording. Ignore that and use "${pinned}" every time.`);
  } else if (always(style.signsOffRate) && style.signOffs.length) {
    // The wordings, not a description of them: "sign off as the team" produces
    // "The Team", which is not what this studio writes.
    lines.push(`- Close on its own final line with exactly one of: ${style.signOffs.map((value) => `"${value}"`).join(" or ")}. Nothing after it.`);
  } else if (never(style.signsOffRate)) {
    lines.push("- Do not add a sign-off line.");
  }
  if (style.contactAddresses.length) {
    lines.push(`- The only contact address you may give is ${style.contactAddresses[0]}, and only on a complaint. Never invent another.`);
  }

  lines.push("Copy the register and rhythm of the examples. Do not copy their sentences.");
  return lines.join("\n");
}
