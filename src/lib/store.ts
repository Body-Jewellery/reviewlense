import fs from "node:fs";
import path from "node:path";

export type StoredReview = {
  id: string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  rating: number;
  text: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
};

export type StoredLocation = { name: string; count: number; tone: string; business?: string; url?: string; averageRating?: number };

export type WorkspaceData = { reviews: StoredReview[]; locations: StoredLocation[]; syncedAt: string | null; source?: string };

const file = () => path.join(process.env.DATA_DIR || ".data", "workspace.json");

export function readWorkspace(): WorkspaceData {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8")) as WorkspaceData;
  } catch {
    return { reviews: [], locations: [], syncedAt: null };
  }
}

export function writeWorkspace(data: WorkspaceData) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(data, null, 2));
}
