import { sentimentFor, topicsFor } from "./review-classify";
import { formatDate } from "./time";

type DemoReview = {
  id: string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  dateISO?: string;
  rating: number;
  text: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
  googleMapsUrl: string;
};

type DemoLocation = { name: string; count: number; tone: string; business: string; url: string; averageRating: number };

const TONE: Record<string, string> = { "Oxford Street": "coral", Liverpool: "blue", Bluewater: "green", Trafford: "gold", Edinburgh: "coral" };
const MAPS: Record<string, string> = {
  "Oxford Street": "https://maps.google.com/?cid=oxford",
  Liverpool: "https://maps.google.com/?cid=liverpool",
  Bluewater: "https://maps.google.com/?cid=bluewater",
  Trafford: "https://maps.google.com/?cid=trafford",
  Edinburgh: "https://maps.google.com/?cid=edinburgh",
};

const RAW: Array<[string, string, number, string]> = [
  ["Oxford Street", "Maya", 5, "Maya was incredible. She explained every step and made the piercing feel calm and professional. The studio was spotless."],
  ["Oxford Street", "Priya", 5, "Beautiful jewellery selection and such a clean environment. My helix healed perfectly thanks to the aftercare advice."],
  ["Oxford Street", "Sam", 4, "Great experience overall, the team was friendly. Appointment started a little late but worth the wait."],
  ["Oxford Street", "Lena", 5, "Professional from start to finish. Maya is an artist — I love my forward helix."],
  ["Oxford Street", "Tom", 3, "The piercing is fine but the consultation felt rushed and I waited 20 minutes."],
  ["Liverpool", "Chloe", 5, "Incredible studio, so clean and the aftercare guidance was lovely. Hannah was brilliant."],
  ["Liverpool", "Isla", 5, "Hannah made me feel safe and comfortable. Excellent hygiene and a gorgeous jewellery range."],
  ["Liverpool", "Ben", 2, "Rude on the phone and the wait was far too long. Not what I expected from the reviews."],
  ["Liverpool", "Ava", 5, "Friendly staff and a beautiful space. My conch piercing healed with no issues at all."],
  ["Liverpool", "Noah", 4, "Good service, clean studio. Could improve the booking reminders but happy with the result."],
  ["Bluewater", "Grace", 5, "Amazing experience with Sophie. She is a true professional and the studio is immaculate."],
  ["Bluewater", "Jack", 5, "Lovely team, great aftercare, and a fantastic jewellery selection. Sophie is the best."],
  ["Bluewater", "Mia", 4, "Clean and professional, slightly pricey but you pay for quality. Happy with my daith."],
  ["Bluewater", "Ethan", 1, "Poor communication and my appointment was late by half an hour. Disappointed."],
  ["Bluewater", "Zoe", 5, "Sophie was incredible, so kind and precise. The hygiene standards are clearly very high."],
  ["Trafford", "Ruby", 5, "Jess made my first piercing calm and professional. Excellent aftercare and a clean studio."],
  ["Trafford", "Leo", 5, "Friendly, clean, and a beautiful jewellery wall. Jess is so talented."],
  ["Trafford", "Evie", 3, "Fine result but the studio felt busy and the wait was awkward. Jewellery choice was good though."],
  ["Trafford", "Max", 5, "Professional and reassuring. My industrial healed great thanks to the aftercare tips."],
  ["Edinburgh", "Freya", 5, "Ava was amazing, so gentle and professional. The studio is spotless and calming."],
  ["Edinburgh", "Cara", 5, "Lovely experience in Edinburgh. Ava gave brilliant aftercare and the jewellery is stunning."],
  ["Edinburgh", "Finn", 4, "Great piercing, clean space, friendly staff. Would have liked a longer consultation."],
];

export function demoData(): { reviews: DemoReview[]; locations: DemoLocation[] } {
  const now = Date.now();
  const reviews: DemoReview[] = RAW.map(([studio, author, rating, text], index) => {
    const daysAgo = Math.min(58, (index * 59) % RAW.length);
    const dateISO = new Date(now - daysAgo * 86400000).toISOString();
    return {
      id: `demo-${index}`,
      studio,
      initials: author.slice(0, 2).toUpperCase(),
      author,
      date: formatDate(dateISO),
      dateISO,
      rating,
      text,
      sentiment: sentimentFor(text, rating),
      topics: topicsFor(text),
      googleMapsUrl: MAPS[studio] || "",
    };
  });
  const locations: DemoLocation[] = Object.keys(TONE).map((name) => ({
    name,
    count: RAW.filter((row) => row[0] === name).length,
    tone: TONE[name],
    business: "Tish Lyon",
    url: MAPS[name] || "",
    averageRating: Number((RAW.filter((row) => row[0] === name).reduce((sum, row) => sum + row[2], 0) / RAW.filter((row) => row[0] === name).length).toFixed(1)),
  }));
  return { reviews, locations };
}
