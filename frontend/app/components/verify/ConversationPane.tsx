"use client";

import { useEffect, useRef } from "react";
import type { CapturedDoc } from "./DocumentPanel";

/** One item in the live session timeline. */
export interface Entry {
  id: number;
  kind: "avatar" | "user" | "event" | "doc";
  text?: string;
  docKey?: "pan" | "aadhaar";
}

interface Props {
  entries: Entry[];
  docs: CapturedDoc[];
  name: string;
  /** The avatar's display name (e.g. "Riya"); falls back to "Assistant". */
  avatarName?: string;
  onRetry?: (key: "pan" | "aadhaar") => void;
}

/**
 * Right-side pane showing the full session in order: the avatar↔user
 * conversation, the captured PAN/Aadhaar details (inline where they happened),
 * and monitoring highlights (face / eye movement).
 */
export default function ConversationPane({ entries, docs, name, avatarName, onRetry }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Keep the newest entry in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries]);

  return (
    <aside style={styles.pane}>
      <div style={styles.head}>
        <span style={styles.dotLive} />
        <span style={styles.headTitle}>Live session</span>
      </div>
      <div ref={scrollRef} style={styles.scroll}>
        {entries.length === 0 && (
          <p style={styles.empty}>The conversation will appear here…</p>
        )}
        {entries.map((e) => {
          if (e.kind === "avatar") {
            return (
              <div key={e.id} style={styles.rowLeft}>
                <span style={styles.who}>{avatarName || "Assistant"}</span>
                <div style={styles.bubbleAvatar}>{e.text}</div>
              </div>
            );
          }
          if (e.kind === "user") {
            return (
              <div key={e.id} style={styles.rowRight}>
                <span style={{ ...styles.who, textAlign: "right" }}>{name || "You"}</span>
                <div style={styles.bubbleUser}>{e.text}</div>
              </div>
            );
          }
          if (e.kind === "event") {
            return (
              <div key={e.id} style={styles.event}>
                <span aria-hidden>👁</span> {e.text}
              </div>
            );
          }
          // doc
          const doc = docs.find((d) => d.key === e.docKey);
          if (!doc) return null;
          return (
            <div key={e.id} style={styles.docCard}>
              <div style={styles.docHead}>
                <span style={styles.docLabel}>{doc.label}</span>
                <span style={styles.docTag}>captured</span>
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
              {onRetry && (
                <button
                  className="ghost"
                  style={styles.retry}
                  onClick={() => onRetry(doc.key)}
                >
                  Retry
                </button>
              )}
            </div>
          );
        })}
      </div>
    </aside>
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
        <span style={mono ? styles.mono : undefined}>
          {value || <span style={styles.dash}>—</span>}
        </span>
        {note && value && <span style={styles.note}>{note}</span>}
      </dd>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  pane: {
    display: "flex",
    flexDirection: "column",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-sm)",
    height: "100%",
    minHeight: 480,
    maxHeight: "84vh",
    overflow: "hidden",
  },
  head: {
    display: "flex",
    alignItems: "center",
    gap: "0.5rem",
    padding: "0.85rem 1rem",
    borderBottom: "1px solid var(--line)",
    background: "var(--cream-soft)",
  },
  dotLive: {
    width: 9,
    height: 9,
    borderRadius: "50%",
    background: "var(--crimson)",
    boxShadow: "0 0 0 3px rgba(229,56,43,0.15)",
  },
  headTitle: { fontWeight: 700, fontSize: "0.9rem" },
  scroll: {
    flex: 1,
    overflowY: "auto",
    padding: "0.9rem",
    display: "flex",
    flexDirection: "column",
    gap: "0.6rem",
  },
  empty: { color: "var(--ink-faint)", fontSize: "0.85rem", textAlign: "center", marginTop: "2rem" },
  rowLeft: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "0.15rem" },
  rowRight: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "0.15rem" },
  who: {
    fontSize: "0.66rem",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--ink-faint)",
    fontWeight: 700,
  },
  bubbleAvatar: {
    background: "var(--cream-soft)",
    border: "1px solid var(--line)",
    borderRadius: "12px 12px 12px 4px",
    padding: "0.55rem 0.75rem",
    fontSize: "0.88rem",
    lineHeight: 1.45,
    maxWidth: "92%",
  },
  bubbleUser: {
    background: "var(--primary)",
    color: "#fff",
    borderRadius: "12px 12px 4px 12px",
    padding: "0.55rem 0.75rem",
    fontSize: "0.88rem",
    lineHeight: 1.45,
    maxWidth: "92%",
  },
  event: {
    background: "rgba(168,106,18,0.12)",
    color: "var(--warn)",
    border: "1px dashed rgba(168,106,18,0.4)",
    borderRadius: "var(--radius-sm)",
    padding: "0.4rem 0.6rem",
    fontSize: "0.8rem",
    fontWeight: 600,
    display: "flex",
    alignItems: "center",
    gap: "0.4rem",
  },
  docCard: {
    background: "var(--surface)",
    border: "1px solid var(--line-strong)",
    borderRadius: "var(--radius-sm)",
    padding: "0.7rem 0.8rem",
    boxShadow: "var(--shadow-sm)",
  },
  docHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: "0.5rem",
  },
  docLabel: { fontWeight: 700, fontSize: "0.9rem" },
  docTag: {
    fontSize: "0.62rem",
    fontWeight: 700,
    textTransform: "uppercase",
    color: "var(--success)",
    background: "var(--success-bg)",
    padding: "0.1rem 0.45rem",
    borderRadius: 999,
  },
  fields: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "0.25rem 0.7rem",
    margin: 0,
  },
  fieldLabel: { color: "var(--ink-soft)", fontSize: "0.78rem", margin: 0 },
  fieldValue: {
    margin: 0,
    fontSize: "0.85rem",
    fontWeight: 600,
    display: "flex",
    alignItems: "center",
    gap: "0.35rem",
    flexWrap: "wrap",
  },
  mono: { fontFamily: "var(--font-mono)", letterSpacing: "0.02em" },
  dash: { color: "var(--ink-faint)", fontWeight: 400 },
  note: {
    fontSize: "0.58rem",
    fontWeight: 700,
    textTransform: "uppercase",
    color: "var(--warn)",
    background: "rgba(168,106,18,0.12)",
    padding: "0.05rem 0.3rem",
    borderRadius: 4,
  },
  retry: { marginTop: "0.5rem", fontSize: "0.78rem", padding: "0.3rem 0.7rem" },
};
