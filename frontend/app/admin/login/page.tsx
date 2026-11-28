"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { login, getMe, logout } from "../../lib/auth";
import BrandLogo from "../../components/BrandLogo";

export default function AdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const res = await login(email.trim(), password);
    if (!res.ok) {
      setBusy(false);
      setError(res.error ?? "Login failed.");
      return;
    }
    const me = await getMe();
    setBusy(false);
    if (me?.role === "admin") {
      router.push("/admin");
    } else {
      logout();
      setError("This account is not an administrator.");
    }
  }

  return (
    <div style={styles.wrap}>
      <div style={styles.card}>
        <div style={styles.accent} />
        <div style={styles.body}>
          <Link href="/" className="mono" style={styles.back}>
            ← snapkyc
          </Link>

          <div style={styles.brand}>
            <BrandLogo size={30} />
            <span style={styles.brandName}>SnapKYC</span>
          </div>

          <p className="eyebrow" style={{ marginTop: "1.4rem" }}>
            admin console
          </p>
          <h1 style={styles.title}>Super-admin sign in</h1>
          <p style={styles.sub}>Onboard and manage your customers.</p>

          <form onSubmit={onSubmit} style={styles.form}>
            <label style={styles.label}>Email</label>
            <input
              type="email"
              placeholder="admin@snapkyc.ai"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoFocus
            />
            <label style={styles.label}>Password</label>
            <input
              type="password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && (
              <p style={styles.error}>
                <span aria-hidden>⚠</span> {error}
              </p>
            )}
            <button type="submit" disabled={busy || !email || !password} style={styles.btn}>
              {busy ? "Signing in…" : "Sign in →"}
            </button>
          </form>
        </div>
      </div>
      <p className="mono" style={styles.footNote}>
        Restricted access · SnapKYC by Whilter AI
      </p>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    minHeight: "100dvh",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "1rem",
    padding: "1.5rem",
    background:
      "radial-gradient(1200px 500px at 50% -10%, rgba(34,51,230,0.10), transparent 60%), var(--cream)",
  },
  card: {
    width: "100%",
    maxWidth: 420,
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-md)",
  },
  accent: {
    height: 5,
    background: "linear-gradient(90deg, var(--primary), var(--magenta), var(--crimson))",
  },
  body: { padding: "2rem 2rem 2.2rem" },
  back: { color: "var(--ink-soft)", fontSize: "0.85rem" },
  brand: { display: "flex", alignItems: "center", gap: "0.6rem", marginTop: "1.1rem" },
  logo: { position: "relative", display: "inline-block", width: 32, height: 20 },
  logoGlow: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 13,
    height: 20,
    borderRadius: 4,
    opacity: 0.85,
    mixBlendMode: "multiply",
  },
  brandName: { fontWeight: 800, fontSize: "1.2rem", letterSpacing: "-0.02em" },
  title: { fontSize: "1.7rem", margin: "0.3rem 0 0.3rem" },
  sub: { color: "var(--ink-soft)", margin: "0 0 1.6rem", fontSize: "0.95rem" },
  form: { display: "flex", flexDirection: "column", gap: "0.45rem" },
  label: {
    fontSize: "0.76rem",
    color: "var(--ink-soft)",
    marginTop: "0.5rem",
    fontWeight: 600,
  },
  error: {
    color: "var(--danger)",
    fontSize: "0.85rem",
    margin: "0.6rem 0 0",
    background: "var(--danger-bg)",
    padding: "0.55rem 0.7rem",
    borderRadius: "var(--radius-sm)",
  },
  btn: {
    marginTop: "1.1rem",
    padding: "0.8rem",
    fontSize: "1rem",
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    boxShadow: "0 8px 24px rgba(34,51,230,0.28)",
  },
  footNote: { color: "var(--ink-faint)", fontSize: "0.75rem" },
};
