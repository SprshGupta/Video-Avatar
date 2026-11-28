"use client";

import Link from "next/link";
import type { CapturedDoc } from "./DocumentPanel";

/** One document's face-match verdict (selfie vs the ID portrait on the card). */
export type FaceVerdict = { match: boolean; confidence: number; reason: string };
export type FaceMatchMap = { pan?: FaceVerdict; aadhaar?: FaceVerdict };
export type PolicyResult = {
  question: string;
  answer: string;
  correct: boolean;
  expected: string;
};

interface ReportProps {
  transactionId: string | null;
  userName: string;
  userPic: string | null;
  docs: CapturedDoc[];
  completedAt: string;
  videoUrl?: string | null;
  faceMatch?: FaceMatchMap;
  policyResults?: PolicyResult[];
  /** The customer's own questions in the open-floor phase (ungraded). */
  openQuestions?: { question: string; answer: string }[];
}

function formatDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * Verification report shown after completion. Images are held in browser state
 * only (never persisted server-side); the backend keeps just the transaction id,
 * masked fields, and audit trail.
 */
export default function Report({
  transactionId,
  userName,
  userPic,
  docs,
  completedAt,
  videoUrl,
  faceMatch,
  policyResults,
  openQuestions,
}: ReportProps) {
  const faceRows = (
    [
      { label: "PAN card", v: faceMatch?.pan },
      { label: "Aadhaar card", v: faceMatch?.aadhaar },
    ] as const
  ).filter((r) => r.v);
  const anyMatch = faceRows.some((r) => r.v!.match);
  const overall =
    faceRows.length === 0 ? "Checking…" : anyMatch ? "Identity confirmed" : "Needs review";
  const overallOk = anyMatch;

  return (
    <div style={styles.wrap}>
      <div style={styles.header}>
        <div style={styles.badge}>✓</div>
        <h1 style={styles.title}>Verification complete</h1>
        <p style={styles.sub}>{userName}, your identity has been verified.</p>
      </div>

      <div style={styles.receipt}>
        <div>
          <span style={styles.receiptLabel}>Transaction ID</span>
          <div className="mono" style={styles.txn}>
            {transactionId ?? "generating…"}
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <span style={styles.receiptLabel}>Completed</span>
          <div style={styles.date}>{formatDate(completedAt)}</div>
        </div>
      </div>

      <div style={styles.grid}>
        {userPic && (
          <figure style={styles.card}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={userPic} alt="Live photo" style={styles.img} />
            <figcaption style={styles.cardHead}>
              <span style={styles.docLabel}>Live photo</span>
              <span style={{ ...styles.tag, ...styles.tagOk }}>Captured</span>
            </figcaption>
          </figure>
        )}

        {docs.map((doc) => (
          <figure key={doc.key} style={styles.card}>
            {doc.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={doc.image} alt={doc.label} style={styles.img} />
            ) : (
              <div style={styles.noImg}>Image not available</div>
            )}
            <figcaption>
              <div style={styles.cardHead}>
                <span style={styles.docLabel}>{doc.label}</span>
                <span style={{ ...styles.tag, ...styles.tagOk }}>Verified</span>
              </div>
              <dl style={styles.fields}>
                <Field label="Name" value={doc.fields.name} />
                <Field
                  label="Number"
                  value={doc.fields.number}
                  note={doc.masked ? "masked" : undefined}
                  mono
                />
                <Field label="DOB" value={doc.fields.dob} />
              </dl>
            </figcaption>
          </figure>
        ))}
      </div>

      {(faceRows.length > 0 || userPic) && (
        <div style={styles.faceWrap}>
          <div style={styles.faceHead}>
            <span style={styles.faceTitle}>Face verification</span>
            <span
              style={{
                ...styles.tag,
                ...(faceRows.length === 0
                  ? styles.tagPending
                  : overallOk
                    ? styles.tagOk
                    : styles.tagWarn),
              }}
            >
              {overall}
            </span>
          </div>
          <p style={styles.faceSub}>
            Your live photo was compared with the portrait on each document.
          </p>
          <div style={styles.faceRows}>
            {faceRows.length === 0 && (
              <span style={styles.faceChecking}>Comparing your photo…</span>
            )}
            {faceRows.map(({ label, v }) => (
              <div key={label} style={styles.faceRow}>
                <span style={styles.faceRowLabel}>Selfie vs {label}</span>
                <span
                  style={{
                    ...styles.faceRowVerdict,
                    color: v!.match ? "var(--success)" : "var(--danger)",
                  }}
                >
                  {v!.match ? "✓ Match" : "✗ No match"}
                  <span style={styles.faceConf}>
                    {Math.round((v!.confidence || 0) * 100)}% confidence
                  </span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {policyResults && policyResults.length > 0 && (
        <div style={styles.faceWrap}>
          <div style={styles.faceHead}>
            <span style={styles.faceTitle}>Policy questions</span>
            <span
              style={{
                ...styles.tag,
                ...(policyResults.every((r) => r.correct) ? styles.tagOk : styles.tagWarn),
              }}
            >
              {policyResults.filter((r) => r.correct).length}/{policyResults.length} correct
            </span>
          </div>
          <p style={styles.faceSub}>
            The customer&apos;s answers, checked against their policy document.
          </p>
          <div style={styles.qaList}>
            {policyResults.map((r, i) => (
              <div key={i} style={styles.qaRow}>
                <span
                  style={{
                    ...styles.qaMark,
                    ...(r.correct ? styles.qaMarkOk : styles.qaMarkBad),
                  }}
                  aria-hidden
                >
                  {r.correct ? "✓" : "✗"}
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={styles.qaQuestion}>{r.question}</div>
                  <div style={styles.qaAnswer}>
                    <span style={styles.qaAnsLabel}>Your answer:</span> {r.answer || "—"}
                  </div>
                  {r.expected && (
                    <div style={r.correct ? styles.qaExpected : styles.qaExpectedBad}>
                      <span style={styles.qaAnsLabel}>Correct answer:</span> {r.expected}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {openQuestions && openQuestions.length > 0 && (
        <div style={styles.faceWrap}>
          <div style={styles.faceHead}>
            <span style={styles.faceTitle}>Your questions</span>
            <span style={{ ...styles.tag, ...styles.tagPending }}>
              {openQuestions.length} asked
            </span>
          </div>
          <p style={styles.faceSub}>
            Questions you asked, and the assistant&apos;s answers.
          </p>
          <div style={styles.qaList}>
            {openQuestions.map((q, i) => (
              <div key={i} style={styles.qaRow}>
                <span style={{ ...styles.qaMark, ...styles.qaMarkAsk }} aria-hidden>
                  ?
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={styles.qaQuestion}>{q.question}</div>
                  <div style={styles.qaAnswer}>
                    <span style={styles.qaAnsLabel}>Assistant:</span> {q.answer || "—"}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {videoUrl && (
        <figure style={styles.videoWrap}>
          <figcaption style={styles.videoCap}>Session recording</figcaption>
          <video src={videoUrl} controls style={styles.video} />
        </figure>
      )}

      <Link href="/">
        <button className="secondary" style={styles.homeBtn}>
          Return home
        </button>
      </Link>
    </div>
  );
}

function Field({
  label,
  value,
  note,
  mono,
}: {
  label: string;
  value: string | null;
  note?: string;
  mono?: boolean;
}) {
  return (
    <>
      <dt style={styles.fieldLabel}>{label}</dt>
      <dd style={styles.fieldValue}>
        <span style={mono ? styles.fieldMono : undefined}>
          {value ? value : <span style={styles.dash}>—</span>}
        </span>
        {note && value && <span style={styles.note}>{note}</span>}
      </dd>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: { maxWidth: 760, margin: "1.5rem auto 0", textAlign: "center" },
  header: { marginBottom: "1.5rem" },
  badge: {
    width: 56,
    height: 56,
    borderRadius: "50%",
    background: "var(--success-bg)",
    color: "var(--success)",
    fontSize: "1.7rem",
    fontWeight: 700,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    margin: "0 auto 0.8rem",
  },
  title: { fontSize: "1.8rem" },
  sub: { color: "var(--ink-soft)", margin: "0.4rem 0 0" },
  receipt: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    flexWrap: "wrap",
    gap: "1rem",
    background: "var(--cream-soft)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    padding: "1rem 1.2rem",
    textAlign: "left",
    marginBottom: "1.5rem",
  },
  receiptLabel: {
    fontSize: "0.72rem",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--ink-faint)",
  },
  txn: { fontSize: "1.05rem", fontWeight: 700, marginTop: "0.2rem", letterSpacing: "0.03em" },
  date: { fontSize: "0.9rem", marginTop: "0.2rem", color: "var(--ink-soft)" },
  grid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
    gap: "1rem",
    textAlign: "left",
    marginBottom: "1.75rem",
  },
  card: {
    margin: 0,
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    overflow: "hidden",
    boxShadow: "var(--shadow-sm)",
  },
  img: { width: "100%", aspectRatio: "3 / 2", objectFit: "cover", display: "block", background: "#000" },
  noImg: {
    width: "100%",
    aspectRatio: "3 / 2",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--ink-faint)",
    fontSize: "0.85rem",
    background: "var(--cream-soft)",
  },
  cardHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "0.7rem 0.85rem 0.4rem",
  },
  docLabel: { fontWeight: 700, fontSize: "0.95rem" },
  tag: { fontSize: "0.68rem", fontWeight: 700, padding: "0.12rem 0.5rem", borderRadius: 999 },
  tagOk: { background: "var(--success-bg)", color: "var(--success)" },
  tagWarn: { background: "rgba(168,106,18,0.14)", color: "var(--warn)" },
  tagPending: { background: "var(--cream-soft)", color: "var(--ink-faint)" },

  // Face verification block
  faceWrap: {
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    padding: "1rem 1.2rem",
    textAlign: "left",
    marginBottom: "1.75rem",
    boxShadow: "var(--shadow-sm)",
  },
  faceHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "0.75rem",
  },
  faceTitle: { fontWeight: 700, fontSize: "1rem" },
  faceSub: {
    color: "var(--ink-soft)",
    fontSize: "0.82rem",
    margin: "0.35rem 0 0.75rem",
  },
  faceRows: { display: "flex", flexDirection: "column", gap: "0.5rem" },
  faceChecking: { color: "var(--ink-faint)", fontSize: "0.85rem" },
  faceRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "0.75rem",
    padding: "0.5rem 0.65rem",
    background: "var(--cream-soft)",
    borderRadius: "var(--radius-sm)",
  },
  faceRowLabel: { fontSize: "0.88rem", fontWeight: 600 },
  faceRowVerdict: {
    fontSize: "0.88rem",
    fontWeight: 700,
    display: "flex",
    alignItems: "center",
    gap: "0.5rem",
  },
  faceConf: { fontSize: "0.7rem", fontWeight: 600, color: "var(--ink-faint)" },
  qaList: { display: "flex", flexDirection: "column", gap: "0.6rem" },
  qaRow: {
    display: "flex",
    gap: "0.65rem",
    alignItems: "flex-start",
    padding: "0.6rem 0.7rem",
    background: "var(--cream-soft)",
    borderRadius: "var(--radius-sm)",
  },
  qaMark: {
    width: 22,
    height: 22,
    borderRadius: "50%",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: "0.8rem",
    fontWeight: 800,
    color: "#fff",
    flexShrink: 0,
    marginTop: "0.1rem",
  },
  qaMarkOk: { background: "var(--success)" },
  qaMarkBad: { background: "var(--danger)" },
  qaMarkAsk: { background: "var(--ink-soft)" },
  qaQuestion: { fontWeight: 700, fontSize: "0.85rem" },
  qaAnswer: { fontSize: "0.83rem", marginTop: "0.15rem", wordBreak: "break-word" },
  qaExpected: { fontSize: "0.8rem", marginTop: "0.1rem", color: "var(--success)" },
  qaExpectedBad: { fontSize: "0.8rem", marginTop: "0.1rem", color: "var(--warn)" },
  qaAnsLabel: { color: "var(--ink-soft)", fontWeight: 600, fontSize: "0.72rem", textTransform: "uppercase", letterSpacing: "0.03em" },
  fields: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "0.3rem 0.8rem",
    margin: 0,
    padding: "0 0.85rem 0.9rem",
  },
  fieldLabel: { color: "var(--ink-soft)", fontSize: "0.8rem", margin: 0 },
  fieldValue: {
    margin: 0,
    fontSize: "0.88rem",
    fontWeight: 600,
    wordBreak: "break-word",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "0.15rem",
  },
  fieldMono: { fontFamily: "var(--font-mono)", letterSpacing: "0.02em" },
  dash: { color: "var(--ink-faint)", fontWeight: 400 },
  note: {
    fontSize: "0.62rem",
    fontWeight: 700,
    textTransform: "uppercase",
    color: "var(--warn)",
    background: "rgba(168,106,18,0.12)",
    padding: "0.05rem 0.35rem",
    borderRadius: 4,
  },
  homeBtn: { padding: "0.7rem 1.6rem" },
  videoWrap: { margin: "0 0 1.75rem" },
  videoCap: {
    fontSize: "0.72rem",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--ink-faint)",
    marginBottom: "0.5rem",
    textAlign: "left",
  },
  video: {
    width: "100%",
    borderRadius: "var(--radius-sm)",
    background: "#000",
    display: "block",
  },
};

