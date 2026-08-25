"use client";

import { Suspense, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";

function LoginInner() {
  const params = useSearchParams();
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "checking">("idle");
  const denied = params.get("denied");
  const error = params.get("error");

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="brand"><span className="brand-mark">R</span><span>ReviewLens</span></div>
        <h1>Review intelligence for Tish Lyon</h1>
        <p className="login-sub">Sign in with a Google account that has been invited by the workspace admin.</p>
        {denied && (
          <div className="login-denied">
            <b>Access request for {denied} was not approved.</b>
            <p>Ask the admin ({""}tech@wbj.team) to invite this address before signing in.</p>
          </div>
        )}
        {error && <div className="login-denied"><b>Something went wrong during sign in. Try again.</b></div>}
        <button
          className="google-button"
          onClick={() => { setStatus("checking"); router.push("/api/auth/app/start"); }}
        >
          {status === "checking" ? "Redirecting…" : "Continue with Google"} <span>→</span>
        </button>
        <p className="login-foot">Protected workspace · only invited accounts can view review data.</p>
      </div>
    </div>
  );
}

export default function Login() {
  return (
    <Suspense fallback={<div className="login-shell"><div className="login-card"><div className="brand"><span className="brand-mark">R</span><span>ReviewLens</span></div></div></div>}>
      <LoginInner />
    </Suspense>
  );
}
