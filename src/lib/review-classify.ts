export function sentimentFor(text: string): "Positive" | "Neutral" | "Negative" {
  const lower = text.toLowerCase();
  const negativeWords = ["bad", "late", "rude", "poor", "awful", "unhappy", "waited", "disappointed"];
  const positiveWords = ["amazing", "excellent", "incredible", "lovely", "great", "clean", "professional", "friendly", "beautiful"];
  if (negativeWords.some((word) => lower.includes(word))) return "Negative";
  if (positiveWords.some((word) => lower.includes(word))) return "Positive";
  return "Neutral";
}

export function topicsFor(text: string): string[] {
  const lower = text.toLowerCase();
  const topics: string[] = [];
  if (/clean|hygiene|sterile|safe/.test(lower)) topics.push("Hygiene & safety");
  if (/aftercare|heal|healing/.test(lower)) topics.push("Aftercare");
  if (/jewell?ery|gold|silver|ring|stud/.test(lower)) topics.push("Jewellery selection");
  if (/artist|piercer|piercing|staff|team/.test(lower)) topics.push("Artist experience");
  return topics;
}
