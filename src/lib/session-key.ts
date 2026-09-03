import crypto from "node:crypto";

/**
 * The one place the cookie key is derived.
 *
 * This existed twice - once in app-auth (which signs the login cookie) and once
 * in google-auth (which AES-encrypts the Google refresh token) - with the same
 * derivation and the same hardcoded development fallback. Only the app-auth copy
 * refused to use that fallback in production, so the refresh-token cookie was
 * encrypted with a constant published in this repository. Two copies of a
 * security check is one copy too many; there is now a single function and a
 * single guard.
 *
 * Fails closed: anything other than a real, long-enough secret throws rather
 * than quietly falling back, because a fallback here is indistinguishable from
 * no encryption at all.
 */

const DEV_FALLBACK = "development-only-change-me";

/** Short enough to be brute-forced is the same as absent, so it is refused too. */
const MIN_SECRET_LENGTH = 24;

export function sessionKey() {
  const secret = process.env.GOOGLE_SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  // NODE_ENV is not a trustworthy production signal on its own: Next preserves
  // an explicitly-set value, so NODE_ENV=development on the host would have
  // re-opened the hole this guard exists to close. Treat any deployed
  // environment as production - Railway, Vercel and Fly all set one of these.
  const deployed =
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.VERCEL || process.env.FLY_APP_NAME);

  if (deployed && (!secret || secret.length < MIN_SECRET_LENGTH)) {
    throw new Error(
      `GOOGLE_SESSION_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in a deployed environment - it signs login cookies and encrypts the Google refresh token.`,
    );
  }
  return crypto.createHash("sha256").update(secret || DEV_FALLBACK).digest();
}

export { DEV_FALLBACK, MIN_SECRET_LENGTH };
