import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";

export const APP_COOKIE = "reviewlens_user";
export const APP_STATE_COOKIE = "reviewlens_app_state";
export const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "tech@wbj.team";

export type AppUser = { email: string; role: "admin" | "member" };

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
  return { email: payload.email, role: payload.email.toLowerCase() === ADMIN_EMAIL.toLowerCase() ? "admin" : "member" };
}

const usersFile = () => path.join(process.env.DATA_DIR || ".data", "users.json");

export function listMembers(): string[] {
  try {
        return JSON.parse(fs.readFileSync(usersFile(), "utf8")) as string[];
  } catch {
    return [];
  }
}

export function saveMember(email: string) {
  const normalized = email.trim().toLowerCase();
  const members = listMembers();
  if (!members.includes(normalized)) members.push(normalized);
  fs.mkdirSync(path.dirname(usersFile()), { recursive: true });
  fs.writeFileSync(usersFile(), JSON.stringify(members, null, 2));
}

export function removeMember(email: string) {
  const normalized = email.trim().toLowerCase();
  fs.mkdirSync(path.dirname(usersFile()), { recursive: true });
  fs.writeFileSync(usersFile(), JSON.stringify(listMembers().filter((member) => member !== normalized), null, 2));
}

export function isAllowed(email: string) {
  return email.toLowerCase() === ADMIN_EMAIL.toLowerCase() || listMembers().includes(email.toLowerCase());
}

export function appCallbackUrl(origin: string) {
  return process.env.APP_REDIRECT_URI || `${origin}/api/auth/app/callback`;
}

export function appAuthUrl(origin: string, state: string) {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || "",
    redirect_uri: appCallbackUrl(origin),
    response_type: "code",
    scope: "openid email",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}
