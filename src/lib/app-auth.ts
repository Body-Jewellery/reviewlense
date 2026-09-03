import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { writeJson } from "./store";

export const APP_COOKIE = "reviewlens_user";

/** Admins pick member passwords by hand, so 6 was too short to be meaningful. */
export const MIN_PASSWORD_LENGTH = 10;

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

/** Sessions older than this are rejected regardless of the cookie's own maxAge. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function key() {
  const secret = process.env.GOOGLE_SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  // Without this the fallback below is a constant published in this repo, and
  // anyone could mint an admin cookie without ever logging in.
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("GOOGLE_SESSION_SECRET must be set in production - it signs login cookies.");
  }
  return crypto.createHash("sha256").update(secret || "development-only-change-me").digest();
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

/**
 * The cookie is a bearer token, so a valid signature alone is not enough:
 * without these two checks a copied cookie authenticates forever, and revoking
 * a user's access does nothing until their cookie happens to expire.
 */
export async function appUser(): Promise<AppUser | null> {
  const cookieStore = await cookies();
  const payload = verifyValue<{ email?: string; issuedAt?: number }>(cookieStore.get(APP_COOKIE)?.value);
  if (!payload?.email || !payload.issuedAt) return null;
  if (Date.now() - payload.issuedAt > SESSION_MAX_AGE_MS) return null;
  // Removing a user must take effect on their next request, not in 30 days.
  if (!findUser(payload.email)) return null;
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
let reconciledFor: string | null = null;

export function ensureAdmin() {
  const users = readUsers();
  // Seeding is gated on the accounts actually existing, never on the memo.
  // Memoising the whole function locked everyone out permanently if users.json
  // went missing while the process was alive: the memo skipped reseeding, so
  // authenticate() found no admin and only a redeploy could recover it.
  const missing = ADMIN_EMAILS.some((email) => !users.some((user) => user.email.toLowerCase() === email));

  // The password reconciliation below costs one synchronous scrypt per admin, so
  // a burst of failed logins would stall the whole app. That part is memoised;
  // reading a five-row JSON file is not worth memoising.
  const configKey = JSON.stringify([process.env.ADMIN_EMAILS, process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD]);
  if (!missing && reconciledFor === configKey) return;
  reconciledFor = configKey;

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

/** Hashed once at startup so an unknown email costs the same scrypt as a known one. */
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString("hex"));

export function authenticate(email: string, password: string): AppUser | null {
  ensureAdmin();
  const user = findUser(email);
  // Always verify against something. Returning early on an unknown email made
  // the response measurably faster and leaked which addresses have accounts.
  const ok = verifyPassword(password, user?.hash ?? DUMMY_HASH);
  if (!user || !ok) return null;
  return { email: user.email, role: isAdminEmail(user.email) ? "admin" : "member" };
}

/** Admin-driven reset. There is no self-service flow: no mail is configured. */
export function setPassword(email: string, password: string) {
  if (!password || password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  const users = readUsers();
  const user = users.find((entry) => entry.email.toLowerCase() === email.trim().toLowerCase());
  if (!user) throw new Error("No account with that email.");
  user.hash = hashPassword(password);
  writeUsers(users);
}

export function listUsers() {
  // Derive the role rather than trusting the stored one, which goes stale when
  // an address is added to or dropped from ADMIN_EMAILS.
  return readUsers().map((user) => ({ email: user.email, role: isAdminEmail(user.email) ? "admin" : "member" }));
}

export function addUser(email: string, password: string) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email address.");
  if (!password || password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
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
