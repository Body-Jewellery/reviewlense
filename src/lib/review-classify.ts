const NEGATIVE_RE = /\b(bad|worst|terrible|awful|unhappy|disappointed|disappointing|rude|poor|waited|late|slow|painful|infected|refund|waste|expensive|crowded|rush(ed)?|ignored)\b/i;
const POSITIVE_RE = /\b(amazing|excellent|incredible|lovely|great|clean|professional|friendly|beautiful|spotless|immaculate|calm|kind|gentle|gorgeous|stunning|perfect|brilliant|talented|reassuring|precise|comfortable|happy|love[d]?|best)\b/i;

export function sentimentFor(text: string, rating?: number): "Positive" | "Neutral" | "Negative" {
  const negative = NEGATIVE_RE.test(text);
  const positive = POSITIVE_RE.test(text);
  if (typeof rating === "number" && rating > 0) {
    if (rating <= 2) return "Negative";
    if (rating >= 4) return negative ? (positive ? "Neutral" : "Negative") : "Positive";
    if (negative) return positive ? "Neutral" : "Negative";
    return positive ? "Positive" : "Neutral";
  }
  if (negative && !positive) return "Negative";
  if (positive && !negative) return "Positive";
  return "Neutral";
}

export function topicsFor(text: string): string[] {
  const lower = text.toLowerCase();
  const topics: string[] = [];
  if (/clean|hygiene|sterile|safe|spotless|immaculate/.test(lower)) topics.push("Hygiene & safety");
  if (/aftercare|heal|healing/.test(lower)) topics.push("Aftercare");
  if (/jewell?ery|gold|silver|ring|stud/.test(lower)) topics.push("Jewellery selection");
  if (/artist|piercer|piercing|staff|team/.test(lower)) topics.push("Artist experience");
  return topics;
}
