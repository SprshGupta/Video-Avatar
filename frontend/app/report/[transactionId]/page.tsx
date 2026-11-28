"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { API_BASE_URL } from "../../components/constants";
import { authHeader } from "../../lib/auth";

interface ReportMeta {
  transaction_id: string;
  user_name: string;
  status: string;
  created_at: string | null;
  fields: Record<string, Record<string, string | null> | null>;
  assets: string[];
}

const KIND_ORDER = ["selfie", "pan", "aadhaar"] as const;
const KIND_LABEL: Record<string, string> = {
  selfie: "Live photo",
  pan: "PAN card",
  aadhaar: "Aadhaar card",
};

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function ReportPage() {
  const params = useParams();
  const router = useRouter();
  const txn = String(params.transactionId ?? "");

  const [meta, setMeta] = useState<ReportMeta | null>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const created: string[] = [];
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/kyc/report/${txn}`, {
          headers: { ...authHeader() },
        });
        if (res.status === 403) throw new Error("You don't have access to this report.");
        if (!res.ok) throw new Error("Report not found.");
        const m: ReportMeta = await res.json();
        if (cancelled) return;
        setMeta(m);

        // Fetch each stored image as an authenticated blob -> object URL.
        const urls: Record<string, string> = {};
        for (const kind of m.assets) {
          const r = await fetch(
            `${API_BASE_URL}/api/kyc/report/${txn}/asset/${kind}`,
            { headers: { ...authHeader() } },
          );
          if (r.ok) {
            const url = URL.createObjectURL(await r.blob());
            urls[kind] = url;
            created.push(url);
          }
        }
        if (!cancelled) setImages(urls);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load report.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      created.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [txn]);

  const onDelete = useCallback(async () => {
    if (!confirm("Delete this report and its stored images? This cannot be undone.")) {
      return;
    }
    await fetch(`${API_BASE_URL}/api/kyc/report/${txn}`, {
      method: "DELETE",
      headers: { ...authHeader() },
    }).catch(() => {});
    router.push("/account");
  }, [txn, router]);

  if (loading) {
    return <main style={styles.wrap}><p style={styles.dim}>Loading report…</p></main>;
  }
  if (error || !meta) {
    return (
      <main style={styles.wrap}>
        <p style={styles.error}>{error || "Report unavailable."}</p>
        <Link href="/account" style={styles.link}>← Back to account</Link>
      </main>
    );
  }

  return (
    <main style={styles.wrap}>
      <Link href="/account" className="mono" style={styles.back}>
        ← account
      </Link>

      <div style={styles.header}>
        <div style={styles.badge}>✓</div>
        <h1 style={styles.title}>Verification report</h1>
        <p style={styles.sub}>{meta.user_name}</p>
      </div>

      <div style={styles.receipt}>
        <div>
          <span style={styles.receiptLabel}>Transaction ID</span>
          <div className="mono" style={styles.txn}>{meta.transaction_id}</div>
        </div>
        <div style={{ textAlign: "right" }}>
          <span style={styles.receiptLabel}>Status</span>
          <div style={styles.status}>{meta.status.replace("_", " ")}</div>
          <div style={styles.date}>{formatDate(meta.created_at)}</div>
        </div>
      </div>

      {meta.assets.length === 0 ? (
        <p style={styles.dim}>
          No stored images for this report (they may have been deleted or were
          never persisted).
        </p>
      ) : (
        <div style={styles.grid}>
          {KIND_ORDER.filter((k) => meta.assets.includes(k)).map((kind) => {
            const f = meta.fields[kind] ?? null;
            return (
              <figure key={kind} style={styles.card}>
                {images[kind] ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={images[kind]} alt={KIND_LABEL[kind]} style={styles.img} />
                ) : (
                  <div style={styles.noImg}>Image unavailable</div>
                )}
                <figcaption>
                  <div style={styles.cardHead}>
                    <span style={styles.docLabel}>{KIND_LABEL[kind]}</span>
                    {kind === "aadhaar" && (
                      <span style={styles.redacted}>redacted</span>
                    )}
                  </div>
                  {f && (
                    <dl style={styles.fields}>
                      <Field label="Name" value={f.name} />
                      <Field label="Number" value={f.number} mono />
                      <Field label="DOB" value={f.dob} />
                    </dl>
                  )}
                </figcaption>
              </figure>
            );
          })}
        </div>
      )}

      {images["video"] && (
        <figure style={styles.videoWrap}>
          <figcaption style={styles.videoCap}>Session recording</figcaption>
          <video src={images["video"]} controls style={styles.video} />
        </figure>
      )}

      <div style={styles.actions}>
        <Link href="/account">
          <button className="secondary">Back to account</button>
        </Link>
        <button onClick={onDelete} style={styles.deleteBtn}>
          Delete report
        </button>
      </div>
    </main>
  );
}

function Field({ label, value, mono }: { label: string; value: string | null; mono?: boolean }) {
  return (
    <>
      <dt style={styles.fieldLabel}>{label}</dt>
      <dd style={{ ...styles.fieldValue, ...(mono ? { fontFamily: "var(--font-mono)" } : {}) }}>
        {value ? value : <span style={styles.dash}>—</span>}
      </dd>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: { maxWidth: 760, margin: "0 auto", padding: "1.5rem", minHeight: "100dvh", position: "relative" },
  back: { color: "var(--ink-soft)", fontSize: "0.85rem" },
  dim: { color: "var(--ink-soft)" },
  error: { color: "var(--danger)" },
  link: { color: "var(--primary)", fontWeight: 600 },
  header: { textAlign: "center", margin: "1.5rem 0" },
  badge: {
    width: 52, height: 52, borderRadius: "50%",
    background: "var(--success-bg)", color: "var(--success)",
    fontSize: "1.5rem", fontWeight: 700,
    display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 0.6rem",
  },
  title: { fontSize: "1.7rem" },
  sub: { color: "var(--ink-soft)", margin: "0.3rem 0 0" },
  receipt: {
    display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "1rem",
    background: "var(--cream-soft)", border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)", padding: "1rem 1.2rem", marginBottom: "1.5rem",
  },
  receiptLabel: { fontSize: "0.72rem", textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--ink-faint)" },
  txn: { fontSize: "1.05rem", fontWeight: 700, marginTop: "0.2rem", letterSpacing: "0.03em" },
  status: { fontSize: "0.9rem", fontWeight: 700, color: "var(--success)", textTransform: "capitalize" },
  date: { fontSize: "0.8rem", color: "var(--ink-soft)", marginTop: "0.1rem" },
  grid: {
    display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
    gap: "1rem", marginBottom: "1.75rem",
  },
  card: {
    margin: 0, background: "var(--surface)", border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)", overflow: "hidden", boxShadow: "var(--shadow-sm)",
  },
  img: { width: "100%", aspectRatio: "3 / 2", objectFit: "cover", display: "block", background: "#000" },
  noImg: {
    width: "100%", aspectRatio: "3 / 2", display: "flex", alignItems: "center", justifyContent: "center",
    color: "var(--ink-faint)", fontSize: "0.85rem", background: "var(--cream-soft)",
  },
  cardHead: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.7rem 0.85rem 0.4rem" },
  docLabel: { fontWeight: 700, fontSize: "0.95rem" },
  redacted: {
    fontSize: "0.62rem", fontWeight: 700, textTransform: "uppercase",
    color: "var(--warn)", background: "rgba(168,106,18,0.12)", padding: "0.05rem 0.35rem", borderRadius: 4,
  },
  fields: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.3rem 0.8rem", margin: 0, padding: "0 0.85rem 0.9rem" },
  fieldLabel: { color: "var(--ink-soft)", fontSize: "0.8rem", margin: 0 },
  fieldValue: { margin: 0, fontSize: "0.88rem", fontWeight: 600, wordBreak: "break-word" },
  dash: { color: "var(--ink-faint)", fontWeight: 400 },
  actions: { display: "flex", gap: "0.75rem", justifyContent: "center", flexWrap: "wrap" },
  deleteBtn: { background: "var(--danger)" },
  videoWrap: { margin: "0 0 1.75rem" },
  videoCap: {
    fontSize: "0.72rem", textTransform: "uppercase", letterSpacing: "0.04em",
    color: "var(--ink-faint)", marginBottom: "0.5rem",
  },
  video: { width: "100%", borderRadius: "var(--radius-sm)", background: "#000", display: "block" },
};
