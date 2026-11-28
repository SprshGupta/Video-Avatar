"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { signup } from "../lib/auth";

export default function SignupPage() {
  const router = useRouter();
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const canSubmit =
    form.name.trim() && form.email.trim().includes("@") && form.password.length >= 6;

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setError("");
    const res = await signup(form.name.trim(), form.email.trim(), form.password);
    setBusy(false);
    if (res.ok) router.push("/account");
    else setError(res.error ?? "Signup failed.");
  };

  return (
    <main style={styles.wrap}>
      <Link href="/" style={styles.back} className="mono">
        ← snapkyc
      </Link>
      <div style={styles.card}>
        <p className="eyebrow">Create your account</p>
        <h1 style={styles.title}>Get started with SnapKYC</h1>
        <p style={styles.sub}>
          Your account keeps your verification history and lets you resume an
          unfinished KYC.
        </p>
        {error && <p style={styles.error}>{error}</p>}
        <form onSubmit={submit} style={styles.form}>
          <label style={styles.label}>
            Full name
            <input type="text" value={form.name} onChange={set("name")} autoFocus />
          </label>
          <label style={styles.label}>
            Email
            <input type="email" value={form.email} onChange={set("email")} placeholder="you@company.com" />
          </label>
          <label style={styles.label}>
            Password
            <input type="password" value={form.password} onChange={set("password")} placeholder="At least 6 characters" />
          </label>
          <button type="submit" disabled={!canSubmit || busy}>
            {busy ? "Creating…" : "Create account"}
          </button>
        </form>
        <p style={styles.foot}>
          Already have an account?{" "}
          <Link href="/login" style={styles.link}>
            Log in
          </Link>
        </p>
      </div>
    </main>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    minHeight: "100dvh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "1.5rem",
    position: "relative",
  },
  back: { position: "absolute", top: 20, left: 24, color: "var(--ink-soft)", fontSize: "0.85rem" },
  card: {
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-md)",
    padding: "2.2rem",
    maxWidth: 440,
    width: "100%",
  },
  title: { fontSize: "1.6rem", margin: "0.4rem 0 0.5rem" },
  sub: { color: "var(--ink-soft)", margin: "0 0 1.5rem" },
  error: {
    color: "var(--danger)",
    background: "var(--danger-bg)",
    padding: "0.6rem 0.8rem",
    borderRadius: 8,
    fontSize: "0.9rem",
    margin: "0 0 1rem",
  },
  form: { display: "flex", flexDirection: "column", gap: "1rem" },
  label: {
    display: "flex",
    flexDirection: "column",
    gap: "0.4rem",
    fontSize: "0.85rem",
    fontWeight: 600,
    color: "var(--ink-soft)",
  },
  foot: { marginTop: "1.3rem", fontSize: "0.9rem", color: "var(--ink-soft)" },
  link: { color: "var(--primary)", fontWeight: 600 },
};
