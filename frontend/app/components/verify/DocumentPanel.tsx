"use client";

import type { ExtractedFields } from "../constants";

export interface CapturedDoc {
  key: "pan" | "aadhaar";
  label: string;
  fields: ExtractedFields;
  masked: boolean;
  /** Cropped JPEG data URL of the captured document (kept client-side only). */
  image?: string;
}

interface DocumentPanelProps {
  docs: CapturedDoc[];
  /** Label of the document currently being worked on, for the pending card. */
  activeLabel?: string;
  /** Pending-card sub-state. */
  pending?: "idle" | "analyzing" | "retry";
  /** Retry hint shown on the pending card when a capture wasn't readable. */
  retryHint?: string;
  /** If provided, captured cards show a Retry button to recapture that document. */
  onRetry?: (key: "pan" | "aadhaar") => void;
}

/**
 * The right-side vertical panel. Captured documents stack top-to-bottom; the
 * document in progress shows a live status card at the bottom.
 */
export default function DocumentPanel({
  docs,
  activeLabel,
  pending = "idle",
  retryHint,
  onRetry,
}: DocumentPanelProps) {
  return (
    <aside style={styles.panel}>
      <div style={styles.header}>
        <span className="mono" style={styles.headerMono}>
          captured_documents
        </span>
        <h2 style={styles.title}>Your details</h2>
      </div>

      <div style={styles.list}>
        {docs.length === 0 && pending === "idle" && (
          <p style={styles.empty}>
            Details you capture will appear here, one card at a time.
          </p>
        )}

        {docs.map((doc) => (
          <DocCard key={doc.key} doc={doc} onRetry={onRetry} />
        ))}

        {activeLabel && pending !== "idle" && (
          <div style={{ ...styles.card, ...styles.cardPending }}>
            <div style={styles.cardHead}>
              <span style={styles.docLabel}>{activeLabel}</span>
              <span
                style={{
                  ...styles.status,
                  ...(pending === "retry" ? styles.statusRetry : styles.statusBusy),
                }}
              >
                {pending === "analyzing" ? "Reading…" : "Try again"}
              </span>
            </div>
            {pending === "analyzing" && (
              <p style={styles.hint}>Analyzing the document. One moment…</p>
            )}
            {pending === "retry" && retryHint && (
              <p style={styles.hint}>{retryHint}</p>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

function DocCard({
  doc,
  onRetry,
}: {
  doc: CapturedDoc;
  onRetry?: (key: "pan" | "aadhaar") => void;
}) {
  return (
    <div style={styles.card}>
      <div style={styles.cardHead}>
        <span style={styles.docLabel}>{doc.label}</span>
        <span style={{ ...styles.status, ...styles.statusOk }}>✓ Captured</span>
      </div>
      <dl style={styles.fields}>
        <Field label="Name" value={doc.fields.name} />
        <Field
          label="Number"
          value={doc.fields.number}
          note={doc.masked ? "masked" : undefined}
          mono
        />
        <Field label="Date of birth" value={doc.fields.dob} />
      </dl>
      {onRetry && (
        <button
          className="secondary"
          style={styles.retryBtn}
          onClick={() => onRetry(doc.key)}
        >
          ↻ Retry — details wrong?
        </button>
      )}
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
  panel: {
    width: "100%",
    height: "100%",
    display: "flex",
    flexDirection: "column",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-sm)",
    overflow: "hidden",
  },
  header: {
    padding: "1.1rem 1.25rem",
    borderBottom: "1px solid var(--line)",
  },
  headerMono: {
    fontSize: "0.72rem",
    color: "var(--ink-faint)",
    letterSpacing: "0.03em",
  },
  title: { fontSize: "1.15rem", marginTop: "0.2rem" },
  list: {
    padding: "1rem",
    display: "flex",
    flexDirection: "column",
    gap: "0.85rem",
    overflowY: "auto",
    flex: 1,
  },
  empty: {
    color: "var(--ink-faint)",
    fontSize: "0.9rem",
    textAlign: "center",
    margin: "2rem 0.5rem",
    lineHeight: 1.5,
  },
  card: {
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    padding: "0.9rem 1rem",
    background: "var(--cream-soft)",
  },
  cardPending: {
    borderStyle: "dashed",
    borderColor: "var(--line-strong)",
    background: "transparent",
  },
  cardHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: "0.6rem",
  },
  docLabel: { fontWeight: 700, fontSize: "0.95rem" },
  status: {
    fontSize: "0.72rem",
    fontWeight: 700,
    padding: "0.15rem 0.5rem",
    borderRadius: 999,
  },
  statusOk: { background: "var(--success-bg)", color: "var(--success)" },
  statusBusy: { background: "rgba(34,51,230,0.1)", color: "var(--primary)" },
  statusRetry: { background: "var(--danger-bg)", color: "var(--danger)" },
  fields: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "0.4rem 0.9rem",
    margin: 0,
  },
  fieldLabel: { color: "var(--ink-soft)", fontSize: "0.82rem", margin: 0 },
  fieldValue: {
    margin: 0,
    fontSize: "0.9rem",
    fontWeight: 600,
    wordBreak: "break-word",
    // Stack the value and the "masked" note so the note sits BELOW the number.
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "0.15rem",
  },
  fieldMono: { fontFamily: "var(--font-mono)", letterSpacing: "0.02em" },
  dash: { color: "var(--ink-faint)", fontWeight: 400 },
  note: {
    fontSize: "0.6rem",
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--warn)",
    background: "rgba(168,106,18,0.12)",
    padding: "0.05rem 0.35rem",
    borderRadius: 4,
  },
  retryBtn: {
    marginTop: "0.7rem",
    width: "100%",
    padding: "0.4rem 0.6rem",
    fontSize: "0.8rem",
  },
  hint: { color: "var(--ink-soft)", fontSize: "0.85rem", margin: 0 },
};
