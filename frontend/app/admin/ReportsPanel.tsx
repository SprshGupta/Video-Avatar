"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ReportDetail,
  ReportSummary,
  fetchReportAsset,
  getReport,
  listReports,
} from "../lib/admin";

function fmt(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

const STATUS_STYLE: Record<string, React.CSSProperties> = {
  verified: { background: "var(--success-bg)", color: "var(--success)" },
  failed: { background: "var(--danger-bg)", color: "var(--danger)" },
  manual_review: { background: "rgba(168,106,18,0.14)", color: "var(--warn)" },
  interrupted: { background: "rgba(168,106,18,0.14)", color: "var(--warn)" },
};

/** "4m 12s" / "48s" / "—". Seconds only below a minute; hours when it runs long. */
function formatDuration(seconds?: number | null): string {
  if (seconds == null || seconds < 0) return "—";
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const sec = seconds % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${sec}s`;
}

/** Rows per page. Each page fetches a selfie thumbnail per row, so this also
 *  bounds how many asset requests the table makes at once. */
const PAGE_SIZE = 10;

export default function ReportsPanel() {
  const [reports, setReports] = useState<ReportSummary[]>([]);
  const [detail, setDetail] = useState<ReportDetail | null>(null);
  const [assets, setAssets] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(0);
  // Selfie thumbnails for the CURRENT page, keyed by transaction id. Fetched
  // per page rather than for the whole list: assets are authenticated blobs, so
  // each one is a request, and a long list would fire hundreds on mount.
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const urlsRef = useRef<string[]>([]);
  const thumbUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    (async () => {
      setReports(await listReports());
      setLoading(false);
    })();
  }, []);

  const revokeAssets = useCallback(() => {
    urlsRef.current.forEach((u) => URL.revokeObjectURL(u));
    urlsRef.current = [];
  }, []);

  const open = useCallback(
    async (txn: string) => {
      const d = await getReport(txn);
      if (!d) return;
      setDetail(d);
      revokeAssets();
      const next: Record<string, string> = {};
      for (const kind of d.assets) {
        const url = await fetchReportAsset(txn, kind);
        if (url) {
          next[kind] = url;
          urlsRef.current.push(url);
        }
      }
      setAssets(next);
    },
    [revokeAssets],
  );

  const close = useCallback(() => {
    setDetail(null);
    setAssets({});
    revokeAssets();
  }, [revokeAssets]);

  // Download the session recording. The asset is already a local object URL;
  // we sniff its blob type for the right extension and trigger a save.
  const downloadVideo = useCallback(async () => {
    if (!assets.video || !detail) return;
    let ext = "webm";
    try {
      const blob = await (await fetch(assets.video)).blob();
      if (blob.type.includes("mp4")) ext = "mp4";
    } catch {
      /* default to webm */
    }
    const a = document.createElement("a");
    a.href = assets.video;
    a.download = `snapkyc-recording-${detail.transaction_id}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [assets, detail]);

  useEffect(() => () => revokeAssets(), [revokeAssets]);

  const pageCount = Math.max(1, Math.ceil(reports.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = reports.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  // Load selfie thumbnails for the visible rows only, and release the previous
  // page's object URLs. Recordings are deliberately NOT fetched: a session video
  // can be tens of megabytes, so the row shows a badge and the modal streams the
  // actual player.
  useEffect(() => {
    let cancelled = false;
    const wanted = pageRows.filter((r) => r.transaction_id && r.assets?.includes("selfie"));
    (async () => {
      const next: Record<string, string> = {};
      const urls: string[] = [];
      for (const r of wanted) {
        const url = await fetchReportAsset(r.transaction_id!, "selfie");
        if (cancelled) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        if (url) {
          next[r.transaction_id!] = url;
          urls.push(url);
        }
      }
      if (cancelled) return;
      thumbUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      thumbUrlsRef.current = urls;
      setThumbs(next);
    })();
    return () => {
      cancelled = true;
    };
    // Keyed on the ids in view, so it re-runs per page and not per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageRows.map((r) => r.transaction_id).join(",")]);

  useEffect(
    () => () => {
      thumbUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      thumbUrlsRef.current = [];
    },
    [],
  );

  if (loading) return <p style={styles.muted}>Loading verifications…</p>;

  return (
    <div style={styles.tableCard}>
      {reports.length === 0 ? (
        <div style={styles.empty}>No verifications yet.</div>
      ) : (
        <div style={styles.scroll}>
          <table style={styles.table}>
            <thead>
              <tr>
                <th style={styles.th}>Customer</th>
                <th style={styles.th}>Transaction</th>
                <th style={styles.th}>Status</th>
                <th style={styles.th}>Mode</th>
                <th style={styles.th}>Length</th>
                <th style={styles.th}>Documents</th>
                <th style={styles.th}>Date</th>
                <th style={{ ...styles.th, textAlign: "right" }}></th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map((r) => (
                <tr key={r.session_id} style={styles.tr}>
                  <td style={{ ...styles.td, fontWeight: 700 }}>{r.user_name}</td>
                  <td style={{ ...styles.td, fontFamily: "var(--font-mono)", fontSize: "0.8rem" }}>
                    {r.transaction_id || "—"}
                  </td>
                  <td style={styles.td}>
                    <span style={{ ...styles.tag, ...(STATUS_STYLE[(r.status || "").toLowerCase()] || styles.tagDim) }}>
                      {r.status}
                    </span>
                  </td>
                  <td style={styles.td}>
                    {r.avatar_used == null ? (
                      // Sessions from before the mode was recorded. Say so
                      // rather than implying voice-only.
                      <span style={styles.dash}>—</span>
                    ) : (
                      <span style={{ ...styles.tag, ...styles.tagDim }}>
                        {r.avatar_used ? "avatar" : "voice"}
                      </span>
                    )}
                  </td>
                  <td style={{ ...styles.td, fontFamily: "var(--font-mono)", fontSize: "0.8rem" }}>
                    {formatDuration(r.duration_seconds)}
                  </td>
                  <td style={styles.td}>
                    <div style={styles.docCell}>
                      {r.transaction_id && thumbs[r.transaction_id] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumbs[r.transaction_id]}
                          alt="Live photo"
                          title="Live photo"
                          style={styles.thumb}
                        />
                      )}
                      {r.assets?.includes("video") && (
                        // A badge, not a frame: session recordings run to tens
                        // of megabytes, so fetching one per row to grab a
                        // thumbnail would be far more costly than it is worth.
                        // The modal streams the real player.
                        <span style={styles.videoBadge} title="Session recording available">
                          ▶ rec
                        </span>
                      )}
                      <span style={styles.docNames}>
                        {r.documents_captured.join(", ") || (
                          !r.assets?.length ? <span style={styles.dash}>—</span> : null
                        )}
                      </span>
                    </div>
                  </td>
                  <td style={styles.td}>{fmt(r.created_at)}</td>
                  <td style={{ ...styles.td, textAlign: "right" }}>
                    {/* Shown for ANY status, not just finished ones: a session
                        left at IN_PROGRESS still has its captured documents,
                        transcript and recording, and admins need to see them. */}
                    {r.transaction_id ? (
                      <button
                        className="secondary"
                        style={styles.viewBtn}
                        onClick={() => open(r.transaction_id!)}
                      >
                        View
                      </button>
                    ) : (
                      // Pre-fix sessions never got an id, so there is no report
                      // to open — say so rather than showing a dead button.
                      <span style={styles.noReport}>No report</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {reports.length > PAGE_SIZE && (
        <div style={styles.pager}>
          <span style={styles.pagerCount}>
            {safePage * PAGE_SIZE + 1}–
            {Math.min((safePage + 1) * PAGE_SIZE, reports.length)} of{" "}
            {reports.length}
          </span>
          <div style={styles.pagerBtns}>
            <button
              className="secondary"
              style={styles.pagerBtn}
              disabled={safePage === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              ← Prev
            </button>
            <span style={styles.pagerPage}>
              Page {safePage + 1} of {pageCount}
            </span>
            <button
              className="secondary"
              style={styles.pagerBtn}
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {detail && (
        <div style={styles.overlay} onClick={close}>
          <div style={styles.modal} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHead}>
              <div>
                <h2 style={styles.h2}>{detail.user_name}</h2>
                <span className="mono" style={styles.txn}>{detail.transaction_id}</span>
              </div>
              <button className="ghost" onClick={close} aria-label="Close">✕</button>
            </div>
            <div style={styles.metaRow}>
              <span style={{ ...styles.tag, ...(STATUS_STYLE[(detail.status || "").toLowerCase()] || styles.tagDim) }}>
                {detail.status}
              </span>
              <span style={styles.metaDate}>{fmt(detail.created_at)}</span>
            </div>

            <div style={styles.docGrid}>
              {(["pan", "aadhaar"] as const).map((k) => {
                const f = detail.fields[k];
                if (!f) return null;
                return (
                  <div key={k} style={styles.docCard}>
                    <div style={styles.docLabel}>{k === "pan" ? "PAN card" : "Aadhaar card"}</div>
                    {assets[k] && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={assets[k]} alt={k} style={styles.docImg} />
                    )}
                    <dl style={styles.fields}>
                      <Field label="Name" value={f.name} />
                      <Field label="Number" value={f.number} mono note={k === "aadhaar" ? "masked" : undefined} />
                      <Field label="DOB" value={f.dob} />
                    </dl>
                  </div>
                );
              })}
              {assets.selfie && (
                <div style={styles.docCard}>
                  <div style={styles.docLabel}>Live photo</div>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={assets.selfie} alt="selfie" style={styles.docImg} />
                </div>
              )}
            </div>

            {assets.video && (
              <figure style={styles.videoWrap}>
                <div style={styles.videoCapRow}>
                  <figcaption style={styles.videoCap}>Session recording</figcaption>
                  <button
                    className="secondary"
                    style={styles.dlBtn}
                    onClick={() => void downloadVideo()}
                  >
                    ↓ Download video
                  </button>
                </div>
                <video src={assets.video} controls style={styles.video} />
              </figure>
            )}

            {detail.policy_results && detail.policy_results.length > 0 && (
              <div style={styles.section}>
                <div style={styles.sectionHead}>
                  <span style={styles.sectionTitle}>Policy questions</span>
                  <span
                    style={{
                      ...styles.tag,
                      ...(detail.policy_results.every((r) => r.correct)
                        ? { background: "var(--success-bg)", color: "var(--success)" }
                        : { background: "rgba(168,106,18,0.14)", color: "var(--warn)" }),
                    }}
                  >
                    {detail.policy_results.filter((r) => r.correct).length}/
                    {detail.policy_results.length} correct
                  </span>
                </div>
                <div style={styles.qaList}>
                  {detail.policy_results.map((r, i) => (
                    <div key={i} style={styles.qaRow}>
                      <span
                        style={{
                          ...styles.qaMark,
                          background: r.correct ? "var(--success)" : "var(--danger)",
                        }}
                      >
                        {r.correct ? "✓" : "✗"}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={styles.qaQ}>{r.question}</div>
                        <div style={styles.qaA}>Answer: {r.answer || "—"}</div>
                        {!r.correct && r.expected && (
                          <div style={styles.qaE}>Expected: {r.expected}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {detail.transcript && detail.transcript.length > 0 && (
              <div style={styles.section}>
                <div style={styles.sectionHead}>
                  <span style={styles.sectionTitle}>Conversation transcript</span>
                </div>
                <div style={styles.transcript}>
                  {detail.transcript.map((t, i) =>
                    t.kind === "event" ? (
                      <div key={i} style={styles.tEvent}>
                        👁 {t.text}
                      </div>
                    ) : (
                      <div
                        key={i}
                        style={t.kind === "user" ? styles.tRowRight : styles.tRowLeft}
                      >
                        <span style={styles.tWho}>
                          {t.kind === "user" ? detail.user_name : "Assistant"}
                        </span>
                        <div
                          style={t.kind === "user" ? styles.tBubbleUser : styles.tBubbleAva}
                        >
                          {t.text}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, value, mono, note }: { label: string; value?: string | null; mono?: boolean; note?: string }) {
  return (
    <>
      <dt style={styles.fieldLabel}>{label}</dt>
      <dd style={styles.fieldValue}>
        <span style={mono ? { fontFamily: "var(--font-mono)" } : undefined}>{value || "—"}</span>
        {note && value && <span style={styles.note}>{note}</span>}
      </dd>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  muted: { color: "var(--ink-faint)", fontSize: "0.9rem" },
  tableCard: {
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-sm)",
  },
  scroll: { overflowX: "auto" },
  table: { width: "100%", borderCollapse: "collapse", minWidth: 640 },
  th: {
    textAlign: "left",
    fontSize: "0.72rem",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--ink-faint)",
    fontWeight: 700,
    padding: "0.8rem 1rem",
    borderBottom: "1px solid var(--line)",
    background: "var(--cream-soft)",
  },
  tr: { borderBottom: "1px solid var(--line)" },
  td: { padding: "0.8rem 1rem", fontSize: "0.9rem", verticalAlign: "middle" },
  tag: {
    fontSize: "0.68rem",
    fontWeight: 700,
    padding: "0.12rem 0.55rem",
    borderRadius: 999,
    textTransform: "uppercase",
  },
  tagDim: { background: "var(--cream-soft)", color: "var(--ink-faint)" },
  viewBtn: { fontSize: "0.8rem", padding: "0.35rem 0.8rem" },
  docCell: { display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" },
  thumb: {
    width: 34,
    height: 34,
    objectFit: "cover",
    borderRadius: "50%",
    border: "1.5px solid var(--line)",
    display: "block",
    background: "#000",
  },
  videoBadge: {
    fontSize: "0.68rem",
    fontWeight: 700,
    padding: "0.12rem 0.4rem",
    borderRadius: 999,
    background: "var(--cream-soft)",
    color: "var(--ink-soft)",
    whiteSpace: "nowrap",
  },
  docNames: { fontSize: "0.85rem" },
  dash: { color: "var(--ink-faint)" },
  pager: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.8rem",
    flexWrap: "wrap",
    padding: "0.7rem 1rem",
    borderTop: "1px solid var(--line)",
    background: "var(--cream-soft)",
  },
  pagerCount: { fontSize: "0.8rem", color: "var(--ink-faint)" },
  pagerBtns: { display: "flex", alignItems: "center", gap: "0.6rem" },
  pagerBtn: { fontSize: "0.8rem", padding: "0.3rem 0.7rem", whiteSpace: "nowrap" },
  pagerPage: { fontSize: "0.8rem", color: "var(--ink-soft)", whiteSpace: "nowrap" },
  noReport: { fontSize: "0.78rem", color: "var(--ink-faint)" },
  empty: { padding: "2.5rem 1rem", textAlign: "center", color: "var(--ink-soft)" },

  overlay: {
    position: "fixed",
    inset: 0,
    background: "rgba(23,21,13,0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "1.5rem",
    zIndex: 50,
    backdropFilter: "blur(2px)",
  },
  modal: {
    width: "100%",
    maxWidth: 640,
    maxHeight: "90vh",
    overflowY: "auto",
    background: "var(--surface)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-md)",
    padding: "1.5rem",
  },
  modalHead: { display: "flex", justifyContent: "space-between", alignItems: "flex-start" },
  h2: { fontSize: "1.25rem", margin: 0 },
  txn: { fontSize: "0.78rem", color: "var(--ink-faint)" },
  metaRow: { display: "flex", alignItems: "center", gap: "0.75rem", margin: "0.6rem 0 1rem" },
  metaDate: { fontSize: "0.85rem", color: "var(--ink-soft)" },
  docGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
    gap: "1rem",
  },
  docCard: {
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    overflow: "hidden",
    background: "var(--cream-soft)",
  },
  docLabel: { fontWeight: 700, fontSize: "0.88rem", padding: "0.55rem 0.7rem 0.3rem" },
  docImg: { width: "100%", aspectRatio: "3 / 2", objectFit: "cover", display: "block", background: "#000" },
  fields: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.2rem 0.6rem", margin: 0, padding: "0.5rem 0.7rem 0.7rem" },
  fieldLabel: { color: "var(--ink-soft)", fontSize: "0.76rem", margin: 0 },
  fieldValue: { margin: 0, fontSize: "0.84rem", fontWeight: 600, display: "flex", gap: "0.35rem", alignItems: "center", flexWrap: "wrap" },
  note: {
    fontSize: "0.56rem",
    fontWeight: 700,
    textTransform: "uppercase",
    color: "var(--warn)",
    background: "rgba(168,106,18,0.12)",
    padding: "0.05rem 0.3rem",
    borderRadius: 4,
  },
  videoWrap: { margin: "1.2rem 0 0" },
  videoCapRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.6rem", marginBottom: "0.4rem" },
  videoCap: { fontSize: "0.72rem", textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--ink-faint)" },
  dlBtn: { fontSize: "0.78rem", padding: "0.35rem 0.7rem", borderRadius: "var(--radius-sm)", whiteSpace: "nowrap" },
  video: { width: "100%", borderRadius: "var(--radius-sm)", background: "#000", display: "block" },

  section: { marginTop: "1.3rem" },
  sectionHead: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.6rem" },
  sectionTitle: { fontWeight: 800, fontSize: "0.95rem" },
  qaList: { display: "flex", flexDirection: "column", gap: "0.5rem" },
  qaRow: { display: "flex", gap: "0.6rem", alignItems: "flex-start", padding: "0.55rem 0.65rem", background: "var(--cream-soft)", borderRadius: "var(--radius-sm)" },
  qaMark: {
    width: 20, height: 20, borderRadius: "50%", color: "#fff", fontSize: "0.72rem",
    fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, marginTop: "0.1rem",
  },
  qaQ: { fontWeight: 700, fontSize: "0.83rem" },
  qaA: { fontSize: "0.82rem", marginTop: "0.1rem", wordBreak: "break-word" },
  qaE: { fontSize: "0.8rem", marginTop: "0.05rem", color: "var(--success)" },

  transcript: {
    display: "flex",
    flexDirection: "column",
    gap: "0.45rem",
    maxHeight: 320,
    overflowY: "auto",
    padding: "0.5rem",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    background: "var(--cream-soft)",
  },
  tRowLeft: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "0.1rem" },
  tRowRight: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "0.1rem" },
  tWho: { fontSize: "0.62rem", textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--ink-faint)", fontWeight: 700 },
  tBubbleAva: { background: "var(--surface)", border: "1px solid var(--line)", borderRadius: "10px 10px 10px 3px", padding: "0.45rem 0.65rem", fontSize: "0.83rem", maxWidth: "90%" },
  tBubbleUser: { background: "var(--primary)", color: "#fff", borderRadius: "10px 10px 3px 10px", padding: "0.45rem 0.65rem", fontSize: "0.83rem", maxWidth: "90%" },
  tEvent: { fontSize: "0.76rem", fontWeight: 600, color: "var(--warn)", padding: "0.2rem 0.4rem" },
};
