import crypto from "node:crypto";
import { cookies } from "next/headers";

const SESSION_COOKIE = "reviewlens_google_session";
const STATE_COOKIE = "reviewlens_google_state";
const SCOPE = "https://www.googleapis.com/auth/business.manage";

function secret() {
  return process.env.GOOGLE_SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET || "development-only-change-me";
}

function encode(value: Buffer | string) {
  return Buffer.from(value).toString("base64url");
}

function decode(value: string) {
  return Buffer.from(value, "base64url");
}

export function callbackUrl(origin: string) {
  return process.env.GOOGLE_REDIRECT_URI || `${origin}/api/auth/google/callback`;
}

export function googleAuthUrl(origin: string, state: string) {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || "",
    redirect_uri: callbackUrl(origin),
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    scope: SCOPE,
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export function encryptSession(payload: object) {
  const iv = crypto.randomBytes(12);
  const key = crypto.createHash("sha256").update(secret()).digest();
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return [encode(iv), encode(encrypted), encode(cipher.getAuthTag())].join(".");
}

export function decryptSession(value: string) {
  try {
    const [ivValue, encryptedValue, tagValue] = value.split(".");
    const key = crypto.createHash("sha256").update(secret()).digest();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, decode(ivValue));
    decipher.setAuthTag(decode(tagValue));
    return JSON.parse(Buffer.concat([decipher.update(decode(encryptedValue)), decipher.final()]).toString("utf8")) as { accessToken: string; refreshToken?: string; expiresAt: number };
  } catch {
    return null;
  }
}

export async function googleSession() {
  const cookieStore = await cookies();
  const value = cookieStore.get(SESSION_COOKIE)?.value;
  return value ? decryptSession(value) : null;
}

export { SESSION_COOKIE, STATE_COOKIE, SCOPE };
