import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { writeJson } from "./store";
import { sessionKey } from "./session-key";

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

type StoredUser = { email: string; hash: string; role: "admin" | "member"; passwordChangedAt?: number };

/** Sessions older than this are rejected regardless of the cookie's own maxAge. */
export const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000 || 30 * 24 * 60 * 60 * 1000;

/**
 * Every cookie that carries a session uses these. The maxAge was previously a
 * `60 * 60 * 24 * 30` literal repeated in three routes alongside this constant,
 * so shortening a session took four edits and any missed one left a cookie
 * outliving the server-side check.
 */
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    maxAge: Math.floor(SESSION_MAX_AGE_MS / 1000),
    path: "/",
  };
}

/** Derivation and the production guard both live in session-key.ts. */
const key = sessionKey;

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
  const stored = findUser(payload.email);
  if (!stored) return null;
  // A password change revokes every session issued before it, so an admin reset
  // actually evicts whoever was holding the old cookie. Accounts predating this
  // field have no stamp and keep their sessions until they expire.
  if (stored.passwordChangedAt && payload.issuedAt < stored.passwordChangedAt) return null;
  return { email: payload.email, role: isAdminEmail(payload.email) ? "admin" : "member" };
}

const usersFile = () => path.join(process.env.DATA_DIR || ".data", "users.json");

function hashPassword(password: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

/**
 * Sole writer of a credential. Stamping the time here rather than at each call
 * site is deliberate: a session issued before a password change has to stop
 * working, and there were four places that set `hash` - one forgotten stamp
 * would silently keep a stolen cookie alive for the full 30 days.
 */
function setCredential<T extends { hash: string; passwordChangedAt?: number }>(user: T, password: string): T {
  user.hash = hashPassword(password);
  user.passwordChangedAt = Date.now();
  return user;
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
      users.push(setCredential({ email, hash: "", role: "admin" as const }, password || "dev-only-password"));
      changed = true;
      continue;
    }

    if (password && !verifyPassword(password, stored.hash)) {
      setCredential(stored, password);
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
  setCredential(user, password);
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
  users.push(setCredential({ email: normalized, hash: "", role: isAdminEmail(normalized) ? "admin" as const : "member" as const }, password));
  writeUsers(users);
}

export function removeUser(email: string) {
  const normalized = email.trim().toLowerCase();
  if (isAdminEmail(normalized)) throw new Error("Cannot remove an admin account.");
  writeUsers(readUsers().filter((user) => user.email.toLowerCase() !== normalized));
}
