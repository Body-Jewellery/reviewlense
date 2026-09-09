import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { writeJson } from "./store";
import { sessionKey } from "./session-key";

export const APP_COOKIE = "sentilense_user";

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

/**
 * Same-origin gate for state-changing requests. `sameSite: "lax"` already stops
 * a cross-site POST carrying the session cookie, but it deliberately does NOT
 * stop a cross-site *top-level navigation*, so `GET /api/auth/google` - which
 * mints OAuth state and starts a redirect - was triggerable by any page on the
 * internet linking to it.
 *
 * Two signals, most trustworthy first:
 *  - `Sec-Fetch-Site`, set by the browser and unforgeable by page script. It is
 *    the only one that catches that navigation case, which sends no `Origin`.
 *  - `Origin` compared against the host the request actually arrived on
 *    (`x-forwarded-host` behind Railway's proxy, else `Host`).
 *
 * Neither header present means the caller is not a browser - curl, the cron
 * job, a health check - and is allowed: CSRF needs a browser to attach the
 * cookie, and refusing here would break every non-browser client instead.
 * `same-site` is deliberately NOT accepted: a sibling subdomain on
 * `up.railway.app` is not us.
 *
 * Exported for every other mutating route to adopt - it takes a plain
 * `Request`, so it works in a route handler, a server action or the proxy.
 */
export function isSameOrigin(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  // "none" is a user-initiated load: address bar, bookmark, or a link the user
  // opened themselves in a new tab. A cross-site page cannot produce it.
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  try {
    return Boolean(host) && new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Railway terminates TLS at its edge and sets `x-forwarded-for`, so the first
 * entry is the client. Locally there is no proxy and no header, so every caller
 * buckets together as "unknown" - correct for a dev machine, and the honest
 * failure mode behind a proxy that strips the header.
 *
 * The header is spoofable by anyone talking to the origin directly. That only
 * lets an attacker dodge their own IP bucket; the per-email limit below still
 * applies, which is why there are two keys and not one.
 */
export function clientIp(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0].trim();
  return forwarded || request.headers.get("x-real-ip") || "unknown";
}

/** Failures inside this window count towards a lockout; older ones are forgotten. */
export const LOGIN_WINDOW_MS = Number(process.env.LOGIN_WINDOW_MINUTES) * 60_000 || 15 * 60_000;
/** Failures per email before that account is refused for the rest of the window. */
export const LOGIN_MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 5;
/** Failures per client IP, across all accounts, before that client is refused. */
export const LOGIN_MAX_FAILURES_PER_IP = Number(process.env.LOGIN_MAX_FAILURES_PER_IP) || 20;

/**
 * Sliding window of failed-login timestamps, keyed twice: `e:<email>` protects
 * one account, `i:<ip>` protects every account from one sprayer.
 *
 * Storing timestamps rather than a counter is what makes it decay. The previous
 * version kept `{ count, lockedUntil }` and never reset the count, so one wrong
 * password every 15 minutes kept a real account locked out permanently - a
 * targeted denial of service against the owner, from an unauthenticated caller.
 *
 * ponytail: in-process, so a restart clears it and a second Railway instance
 * would keep its own copy. There is no Redis here and one container is the whole
 * deployment. It is a speed bump against online guessing, not a bouncer - the
 * real defence is the scrypt cost below and a long ADMIN_PASSWORD. Move the map
 * to the JSON store on /data if this ever runs more than one instance.
 * The sweep is O(keys) per attempt, bounded at MAX_TRACKED_KEYS.
 */
const failures = new Map<string, number[]>();

/** Bound on the map: a sprayer would otherwise mint a key per address, forever. */
const MAX_TRACKED_KEYS = 5000;

function prune(now: number) {
  for (const [key, times] of failures) {
    const live = times.filter((time) => now - time < LOGIN_WINDOW_MS);
    if (live.length) failures.set(key, live);
    else failures.delete(key);
  }
}

/** Milliseconds to wait before another attempt is accepted; 0 when allowed. */
export function loginRetryAfterMs(email: string, ip: string, now = Date.now()) {
  prune(now);
  const wait = (key: string, limit: number) => {
    const times = failures.get(key);
    if (!times || times.length < limit) return 0;
    // At the limit: wait until the failure that put us there leaves the window.
    return LOGIN_WINDOW_MS - (now - times[times.length - limit]);
  };
  return Math.max(wait(`e:${email}`, LOGIN_MAX_FAILURES), wait(`i:${ip}`, LOGIN_MAX_FAILURES_PER_IP));
}

export function recordLoginFailure(email: string, ip: string, now = Date.now()) {
  prune(now);
  for (const key of [`e:${email}`, `i:${ip}`]) {
    failures.set(key, [...(failures.get(key) || []), now]);
  }
  if (failures.size > MAX_TRACKED_KEYS) {
    // Pruning only drops keys that have aged out. Under a flood nothing has, so
    // shed the least recently active instead of growing without bound.
    const stale = [...failures.entries()]
      .sort((a, b) => a[1][a[1].length - 1] - b[1][b[1].length - 1])
      .slice(0, failures.size - MAX_TRACKED_KEYS);
    for (const [key] of stale) failures.delete(key);
  }
}

/** A correct password clears that account. The IP bucket stands: it is not the account's to clear. */
export function clearLoginFailures(email: string) {
  failures.delete(`e:${email}`);
}

/** Test hook: proves the map is pruned rather than growing for the process's lifetime. */
export function trackedLoginKeys() {
  return failures.size;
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

/**
 * scrypt parameters. These used to be Node's defaults, taken implicitly: a
 * stored hash recorded nothing about how it was made, so the cost could never
 * be raised without invalidating every password on the volume.
 *
 * Now the parameters are written into the hash and read back for verification,
 * which makes the cost a dial. `SCRYPT_COST` is N and must be a power of two.
 *
 * ponytail: 2^15 by default - 33MB and ~60ms per hash on Railway's shared CPU,
 * twice Node's default. OWASP's cheat sheet asks for 2^17, which is ~1s and
 * 134MB here, and `scryptSync` blocks the event loop: at 2^17 a handful of
 * logins stalls the whole dashboard, so raising it is a self-inflicted denial
 * of service on one small container. Raise SCRYPT_COST when the login path moves
 * off the request thread (`crypto.scrypt` + a queue), not before.
 */
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const scryptCost = () => Number(process.env.SCRYPT_COST) || 32768;

/** Node's default maxmem is 32MB, which N=2^15 already exceeds. Derive it instead. */
function derive(password: string, salt: string, N: number, r: number, p: number) {
  return crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }).toString("hex");
}

type StoredHash = { N: number; r: number; p: number; salt: string; hash: string; legacy: boolean };

/**
 * Two formats, and the old one must keep working - the live users.json is full
 * of it and getting this wrong locks everyone out of the dashboard.
 *
 *   legacy  `<salt>:<hash>`                       scryptSync(pw, salt, 64), Node's defaults
 *   current `scrypt:<N>:<r>:<p>:<salt>:<hash>`
 */
function parseHash(stored: string): StoredHash | null {
  const parts = stored.split(":");
  if (parts.length === 2 && parts[0] && parts[1]) return { N: 16384, r: 8, p: 1, salt: parts[0], hash: parts[1], legacy: true };
  if (parts.length === 6 && parts[0] === "scrypt") {
    const [, N, r, p, salt, hash] = parts;
    if (!salt || !hash) return null;
    return { N: Number(N), r: Number(r), p: Number(p), salt, hash, legacy: false };
  }
  return null;
}

function hashPassword(password: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  const N = scryptCost();
  return `scrypt:${N}:${SCRYPT_R}:${SCRYPT_P}:${salt}:${derive(password, salt, N, SCRYPT_R, SCRYPT_P)}`;
}

/** True when the stored hash was made with anything other than today's parameters. */
function needsRehash(stored: string) {
  const parsed = parseHash(stored);
  return !parsed || parsed.legacy || parsed.N !== scryptCost() || parsed.r !== SCRYPT_R || parsed.p !== SCRYPT_P;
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
  const parsed = parseHash(stored);
  if (!parsed) return false;
  try {
    // Verified with the parameters the hash was written with, never today's.
    const test = derive(password, parsed.salt, parsed.N, parsed.r, parsed.p);
    return crypto.timingSafeEqual(Buffer.from(test), Buffer.from(parsed.hash));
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
  // Digested, not stored. The memo only ever needs "same config as last time",
  // and the plaintext version of this string kept ADMIN_PASSWORD alive in the
  // process for its whole lifetime - readable in a heap dump or a core file.
  const configKey = crypto
    .createHash("sha256")
    .update(JSON.stringify([process.env.ADMIN_EMAILS, process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD]))
    .digest("hex");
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

/**
 * Rewrites a hash under today's parameters. Deliberately NOT via
 * `setCredential`: this is the one credential write that must not stamp
 * `passwordChangedAt`, because the password has not changed. Stamping it would
 * make a routine cost bump silently sign the user out of every other device.
 */
function upgradeHash(email: string, password: string) {
  const users = readUsers();
  const user = users.find((entry) => entry.email.toLowerCase() === email.toLowerCase());
  if (!user) return;
  user.hash = hashPassword(password);
  writeUsers(users);
}

export function authenticate(email: string, password: string): AppUser | null {
  ensureAdmin();
  const user = findUser(email);
  // Always verify against something. Returning early on an unknown email made
  // the response measurably faster and leaked which addresses have accounts.
  const ok = verifyPassword(password, user?.hash ?? DUMMY_HASH);
  if (!user || !ok) return null;
  // A successful login is the only moment the plaintext exists, so it is the
  // only place an old hash can be upgraded. A read-only volume must not turn a
  // valid password into a failed login, hence the swallow.
  if (needsRehash(user.hash)) {
    try {
      upgradeHash(user.email, password);
    } catch {
      // Best effort: the login stands either way, and the next one retries.
    }
  }
  return { email: user.email, role: isAdminEmail(user.email) ? "admin" : "member" };
}

/**
 * Admin-driven reset for member accounts. There is no self-service flow: no
 * mail is configured.
 *
 * Admins are refused, the same rule `removeUser` already applies. All admins
 * are peers, so "any admin may reset any admin" means any one of them can lock
 * the owner out of their own dashboard, and the reset button is hidden for
 * admin rows in the UI anyway - allowing it only through the API surprises.
 * An admin password is rotated where it is authoritative: `ADMIN_PASSWORD` in
 * the environment, which `ensureAdmin()` reconciles on the next request. That
 * path also covers the compromised-password case, and unlike this one it cannot
 * be driven by whoever stole the session.
 */
export function setPassword(email: string, password: string) {
  const normalized = email.trim().toLowerCase();
  if (isAdminEmail(normalized)) throw new Error("Rotate ADMIN_PASSWORD to change an admin password.");
  if (!password || password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  const users = readUsers();
  const user = users.find((entry) => entry.email.toLowerCase() === normalized);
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
