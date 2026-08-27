const NEGATIVE_RE = /\b(bad|worst|terrible|awful|unhappy|disappointed|disappointing|rude|poor|waited|late|slow|painful|infected|refund|waste|expensive|crowded|rush(ed)?|ignored)\b/i;
const POSITIVE_RE = /\b(amazing|excellent|incredible|lovely|great|clean|professional|friendly|beautiful|spotless|immaculate|calm|kind|gentle|gorgeous|stunning|perfect|brilliant|talented|reassuring|precise|comfortable|happy|love[d]?|best)\b/i;

export function sentimentFor(text: string, rating?: number): "Positive" | "Neutral" | "Negative" {
  const negative = NEGATIVE_RE.test(text);
  const positive = POSITIVE_RE.test(text);
  if (typeof rating === "number" && rating > 0) {
    if (rating <= 2) return "Negative";
    // A 5-star rating is the reviewer's own verdict. Trust it over the word lists,
    // which cannot tell "wasn't painful" or "never felt rushed" from a complaint.
    if (rating >= 5) return "Positive";
    // 4 stars is still a good review; only an all-negative body pulls it to Neutral.
    if (rating === 4) return negative && !positive ? "Neutral" : "Positive";
    // ponytail: 3 stars and unrated reviews fall back to keyword matching with no
    // negation handling. Add a negation window if that ever misclassifies visibly.
    if (negative) return positive ? "Neutral" : "Negative";
    return positive ? "Positive" : "Neutral";
  }
  if (negative && !positive) return "Negative";
  if (positive && !negative) return "Positive";
  return "Neutral";
}

/**
 * Word-boundary anchored, like the sentiment lists above. Without \b these were
 * substring matches, and at a piercing studio that is catastrophic: "studio"
 * contains "stud" and "reassuring" contains "ring", so most reviews were tagged
 * Jewellery selection. "team" likewise matched "steam".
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
