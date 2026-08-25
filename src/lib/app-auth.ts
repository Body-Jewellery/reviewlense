import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";

export const APP_COOKIE = "reviewlens_user";
export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "hemant@wbj.team").toLowerCase();
const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "ReviewLens2026!wbj";

export type AppUser = { email: string; role: "admin" | "member" };

type StoredUser = { email: string; hash: string; role: "admin" | "member" };

function key() {
  return crypto.createHash("sha256").update(process.env.GOOGLE_SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET || "development-only-change-me").digest();
}

function encode(value: Buffer | string) {
  return Buffer.from(value).toString("base64url");
}

function decode(value: string) {
  return Buffer.from(value, "base64url");
}

export function signValue(payload: object) {
  const body = encode(JSON.stringify(payload));
  const mac = encode(crypto.createHmac("sha256", key()).update(body).digest());
  return `${body}.${mac}`;
}

export function verifyValue<T>(value: string | undefined): T | null {
  if (!value) return null;
  try {
    const [body, mac] = value.split(".");
    const expected = encode(crypto.createHmac("sha256", key()).update(body).digest());
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    return JSON.parse(decode(body).toString("utf8")) as T;
  } catch {
    return null;
  }
}

export async function appUser(): Promise<AppUser | null> {
  const cookieStore = await cookies();
  const payload = verifyValue<{ email?: string }>(cookieStore.get(APP_COOKIE)?.value);
  if (!payload?.email) return null;
  return { email: payload.email, role: payload.email.toLowerCase() === ADMIN_EMAIL ? "admin" : "member" };
}

const usersFile = () => path.join(process.env.DATA_DIR || ".data", "users.json");

function hashPassword(password: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64).toString("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(test), Buffer.from(hash));
  } catch {
    return false;
  }
}

export function readUsers(): StoredUser[] {
  try {
    return JSON.parse(fs.readFileSync(usersFile(), "utf8")) as StoredUser[];
  } catch {
    return [];
  }
}

export function writeUsers(users: StoredUser[]) {
  fs.mkdirSync(path.dirname(usersFile()), { recursive: true });
  fs.writeFileSync(usersFile(), JSON.stringify(users, null, 2));
}

export function ensureAdmin() {
  const users = readUsers();
  if (!users.some((user) => user.email.toLowerCase() === ADMIN_EMAIL)) {
    users.push({ email: ADMIN_EMAIL, hash: hashPassword(DEFAULT_ADMIN_PASSWORD), role: "admin" });
    writeUsers(users);
  }
}

export function findUser(email: string) {
  return readUsers().find((user) => user.email.toLowerCase() === email.toLowerCase());
}

export function authenticate(email: string, password: string): AppUser | null {
  ensureAdmin();
  const user = findUser(email);
  if (!user) return null;
  if (!verifyPassword(password, user.hash)) return null;
  return { email: user.email, role: user.role };
}

export function listUsers() {
  return readUsers().map((user) => ({ email: user.email, role: user.role }));
}

export function addUser(email: string, password: string) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email address.");
  if (!password || password.length < 6) throw new Error("Password must be at least 6 characters.");
  const users = readUsers();
  const normalized = email.trim().toLowerCase();
  if (users.some((user) => user.email.toLowerCase() === normalized)) throw new Error("That email already has access.");
  const role = normalized === ADMIN_EMAIL ? "admin" : "member";
  users.push({ email: normalized, hash: hashPassword(password), role });
  writeUsers(users);
}

export function removeUser(email: string) {
  const normalized = email.trim().toLowerCase();
  if (normalized === ADMIN_EMAIL) throw new Error("Cannot remove the admin account.");
  writeUsers(readUsers().filter((user) => user.email.toLowerCase() !== normalized));
}
