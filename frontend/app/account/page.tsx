"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  AuthUser,
  getMe,
  getMySessions,
  logout,
  SessionSummary,
} from "../lib/auth";

const STATUS_STYLE: Record<string, React.CSSProperties> = {
  VERIFIED: { background: "var(--success-bg)", color: "var(--success)" },
  IN_PROGRESS: { background: "rgba(34,51,230,0.1)", color: "var(--primary)" },
  MANUAL_REVIEW: { background: "rgba(168,106,18,0.14)", color: "var(--warn)" },
  FAILED: { background: "var(--danger-bg)", color: "var(--danger)" },
};

function formatDate(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function AccountPage() {
  const router = useRouter();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const me = await getMe();
      if (cancelled) return;
      if (!me) {
        router.replace("/login");
        return;
      }
      setUser(me);
      setSessions(await getMySessions());
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const doLogout = useCallback(() => {
    logout();
    router.replace("/login");
  }, [router]);

  if (loading) {
    return <main style={styles.wrap}><p style={styles.dim}>Loading your account…</p></main>;
  }

  const resumable = sessions.find((s) => s.resumable);

  return (
    <main style={styles.wrap}>
      <header style={styles.topbar}>
        <Link href="/" className="mono" style={styles.brand}>
          snapkyc
        </Link>
        <div style={styles.topRight}>
          <span style={styles.dim}>{user?.email}</span>
          <button className="ghost" onClick={doLogout}>
            Log out
          </button>
        </div>
      </header>

      <section style={styles.hello}>
        <p className="eyebrow">Your account</p>
        <h1 style={styles.h1}>Hello, {user?.name.split(" ")[0]}</h1>
        <div style={styles.actions}>
          <Link href="/verify">
            <button style={styles.primaryBtn}>Start new KYC</button>
          </Link>
          {resumable && (
            <Link href={`/verify?resume=${resumable.session_id}`}>
              <button className="secondary">Resume unfinished KYC</button>
            </Link>
          )}
        </div>
      </section>

      <section>
        <h2 style={styles.h2}>Verification history</h2>
        {sessions.length === 0 ? (
          <p style={styles.dim}>
            No verifications yet. Start your first KYC above.
          </p>
        ) : (
          <div style={styles.list}>
            {sessions.map((s) => (
              <div key={s.session_id} style={styles.card}>
                <div style={styles.cardMain}>
                  <div style={styles.cardTop}>
                    <span
                      style={{
                        ...styles.badge,
                        ...(STATUS_STYLE[s.status] ?? {}),
                      }}
                    >
                      {s.status.replace("_", " ")}
                    </span>
                    <span className="mono" style={styles.date}>
                      {formatDate(s.created_at)}
                    </span>
                  </div>
                  <p style={styles.cardMeta}>
                    Step: <strong>{s.state.replace(/_/g, " ")}</strong>
                    {s.documents_captured.length > 0 && (
                      <> · Captured: {s.documents_captured.join(", ").toUpperCase()}</>
                    )}
                  </p>
                </div>
                {s.resumable ? (
                  <Link href={`/verify?resume=${s.session_id}`}>
                    <button className="secondary" style={styles.rowBtn}>
                      Resume →
                    </button>
                  </Link>
                ) : s.status === "VERIFIED" && s.transaction_id ? (
                  <Link href={`/report/${s.transaction_id}`}>
                    <button className="secondary" style={styles.rowBtn}>
                      View report →
                    </button>
                  </Link>
                ) : (
                  <span style={styles.doneTag}>—</span>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: { maxWidth: 760, margin: "0 auto", padding: "1.5rem", minHeight: "100dvh" },
  topbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: "1.25rem",
    borderBottom: "1px solid var(--line)",
  },
  brand: { fontWeight: 800, fontSize: "1.05rem" },
  topRight: { display: "flex", alignItems: "center", gap: "1rem" },
  dim: { color: "var(--ink-soft)", fontSize: "0.9rem" },
  hello: { margin: "2rem 0 2.5rem" },
  h1: { fontSize: "2rem", margin: "0.3rem 0 1.2rem" },
  actions: { display: "flex", gap: "0.75rem", flexWrap: "wrap" },
  primaryBtn: {
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    padding: "0.75rem 1.6rem",
    boxShadow: "0 8px 24px rgba(34,51,230,0.25)",
  },
  h2: { fontSize: "1.2rem", marginBottom: "1rem" },
  list: { display: "flex", flexDirection: "column", gap: "0.75rem" },
  card: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "1rem",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    padding: "1rem 1.2rem",
  },
  cardMain: { minWidth: 0 },
  cardTop: { display: "flex", alignItems: "center", gap: "0.7rem", marginBottom: "0.4rem" },
  badge: {
    fontSize: "0.72rem",
    fontWeight: 700,
    padding: "0.15rem 0.55rem",
    borderRadius: 999,
    textTransform: "capitalize",
  },
  date: { fontSize: "0.72rem", color: "var(--ink-faint)" },
  cardMeta: { margin: 0, fontSize: "0.9rem", color: "var(--ink-soft)" },
  rowBtn: { padding: "0.5rem 1rem", fontSize: "0.9rem" },
  doneTag: { fontSize: "0.85rem", color: "var(--ink-faint)", fontWeight: 600 },
};
