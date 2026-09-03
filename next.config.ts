import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

/**
 * Security headers. There were none, on an app authenticated by a cookie.
 *
 * `script-src` allows inline scripts, and that is a deliberate, stated
 * trade-off rather than an oversight. Next injects its own inline bootstrap
 * scripts; a first attempt at `script-src 'self'` alone blocked them and broke
 * hydration outright - caught by rendering the page, not by reading the header
 * back with curl. The strict alternative is a per-request nonce issued from
 * proxy.ts, which this version's own CSP guide notes forces **every** page into
 * dynamic rendering and rules out static shells.
 *
 * That cost is not worth paying here: the app loads nothing third-party, has no
 * `dangerouslySetInnerHTML`, `innerHTML` or `eval` anywhere in src, and renders
 * no user-supplied markup - review text goes through React as text. The parts of
 * CSP that actually defend this app (frame-ancestors, form-action, object-src,
 * base-uri, connect-src) are all fully enforced. Revisit if a third-party
 * script or any HTML-rendering path is ever added.
 *
 * 'unsafe-eval' is development only: React uses eval to rebuild server error
 * stacks in the browser. It is not needed in production.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  // Only this origin. Google is reached by navigation, not by fetch.
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

const securityHeaders = [
  // Without HSTS the very first request can be stripped to HTTP and the session
  // cookie read off the wire.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // The app is never framed, so denying it outright removes clickjacking.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Review URLs and branch names should not travel to Google in a Referer.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Content-Security-Policy", value: csp },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
