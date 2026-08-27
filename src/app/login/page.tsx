"use client";

import { Suspense, useState } from "react";
import { useRouter } from "next/navigation";
import BrandMark from "@/components/brand-mark";

function LoginInner() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok) {
        router.push("/");
        router.refresh();
      } else {
        setError(data?.error || "Sign in failed.");
      }
    } catch {
      setError("Sign in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="brand"><BrandMark /><span>ReviewLens</span></div>
        <h1>Review intelligence for Tish Lyon</h1>
        <p className="login-sub">Sign in with your invited workspace email and password.</p>
        {error && <div className="login-denied"><b>{error}</b></div>}
        <form onSubmit={submit} className="login-form">
          <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@wbj.team" required />
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password" required />
          <button type="submit" className="google-button" disabled={busy}>{busy ? "Signing in…" : "Sign in"} <span>→</span></button>
        </form>
        <p className="login-foot">Protected workspace · only invited accounts can view review data.</p>
      </div>
    </div>
  );
}

export default function Login() {
  return (
    <Suspense fallback={<div className="login-shell"><div className="login-card"><div className="brand"><BrandMark /><span>ReviewLens</span></div></div></div>}>
      <LoginInner />
    </Suspense>
  );
}
