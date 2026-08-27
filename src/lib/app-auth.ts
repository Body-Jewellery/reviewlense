import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { writeJson } from "./store";

export const APP_COOKIE = "reviewlens_user";

/** Every address here gets the admin role. ADMIN_EMAIL stays supported as a single-value alias. */
export const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || "hemant@wbj.team")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

export const ADMIN_EMAIL = ADMIN_EMAILS[0];

export function isAdminEmail(email: string) {
  return ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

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
    if (mac.length !== expected.length) return null;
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
  return { email: payload.email, role: isAdminEmail(payload.email) ? "admin" : "member" };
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
  writeJson(usersFile(), users);
}

/**
 * Reconciles admin accounts with ADMIN_EMAILS / ADMIN_PASSWORD.
 *
 * ADMIN_PASSWORD is authoritative: rotating it in the environment must actually
 * rotate the password. Seeding alone would leave a compromised hash in place on
 * a persistent volume, so a stored admin hash that no longer matches is replaced.
 * There is no in-app password change, so the environment cannot clobber one.
 */
export function ensureAdmin() {
  const users = readUsers();
  const password = process.env.ADMIN_PASSWORD;
  let changed = false;

  for (const email of ADMIN_EMAILS) {
    const stored = users.find((user) => user.email.toLowerCase() === email);

    if (!stored) {
      if (!password) {
        if (process.env.NODE_ENV === "production") throw new Error("ADMIN_PASSWORD must be set to seed the admin account.");
        console.warn("ADMIN_PASSWORD unset - seeding admin accounts with a development-only password.");
      }
      users.push({ email, hash: hashPassword(password || "dev-only-password"), role: "admin" });
      changed = true;
      continue;
    }

    if (password && !verifyPassword(password, stored.hash)) {
      stored.hash = hashPassword(password);
      changed = true;
    }
    // An address promoted into ADMIN_EMAILS later still carries role "member".
    if (stored.role !== "admin") {
      stored.role = "admin";
      changed = true;
    }
  }

  if (changed) writeUsers(users);
}

export function findUser(email: string) {
  return readUsers().find((user) => user.email.toLowerCase() === email.toLowerCase());
}

export function authenticate(email: string, password: string): AppUser | null {
  ensureAdmin();
  const user = findUser(email);
  if (!user) return null;
  if (!verifyPassword(password, user.hash)) return null;
  return { email: user.email, role: isAdminEmail(user.email) ? "admin" : "member" };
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
  users.push({ email: normalized, hash: hashPassword(password), role: isAdminEmail(normalized) ? "admin" : "member" });
  writeUsers(users);
}

export function removeUser(email: string) {
  const normalized = email.trim().toLowerCase();
  if (isAdminEmail(normalized)) throw new Error("Cannot remove an admin account.");
  writeUsers(readUsers().filter((user) => user.email.toLowerCase() !== normalized));
}
