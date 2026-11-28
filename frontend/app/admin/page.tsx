"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { getMe, logout } from "../lib/auth";
import {
  Customer,
  CustomerInput,
  createCustomer,
  deleteCustomer,
  listCustomers,
  openPolicyDoc,
  uploadPolicyDoc,
} from "../lib/admin";
import ReportsPanel from "./ReportsPanel";
import GuardrailsPanel from "./GuardrailsPanel";
import PivcProfilePanel from "./PivcProfilePanel";
import BrandLogo from "../components/BrandLogo";

const EMPTY: CustomerInput = { name: "", mobile: "", email: "", dob: "", address: "" };
type Tab = "customers" | "reports" | "guardrails";

export default function AdminDashboard() {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  // Verifications is the landing tab — reviewing KYC sessions is the day-to-day
  // job here; customer/guardrail admin is occasional setup work.
  const [tab, setTab] = useState<Tab>("reports");
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  // Customer whose verification-call declarations are being edited.
  const [pivcFor, setPivcFor] = useState<Customer | null>(null);
  const [form, setForm] = useState<CustomerInput>(EMPTY);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingDoc, setPendingDoc] = useState<File | null>(null);

  const refresh = useCallback(async (q = "") => {
    setCustomers(await listCustomers(q));
  }, []);

  useEffect(() => {
    (async () => {
      const me = await getMe();
      if (me?.role !== "admin") {
        router.replace("/admin/login");
        return;
      }
      setReady(true);
      await refresh();
    })();
  }, [router, refresh]);

  function openCreate() {
    setForm(EMPTY);
    setPendingDoc(null);
    setError("");
    setShowCreate(true);
  }

  async function onboard(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!form.name.trim() || !form.mobile.trim()) {
      setError("Name and mobile number are required.");
      return;
    }
    setBusy(true);
    const res = await createCustomer(form);
    if (!res.ok || !res.customer) {
      setBusy(false);
      setError(res.error ?? "Failed to onboard.");
      return;
    }
    if (pendingDoc) await uploadPolicyDoc(res.customer.id, pendingDoc);
    setBusy(false);
    setShowCreate(false);
    await refresh(search);
  }

  async function onDelete(id: string, name: string) {
    if (!confirm(`Delete ${name} and their documents?`)) return;
    await deleteCustomer(id);
    await refresh(search);
  }

  async function onUpload(id: string, file: File | null) {
    if (!file) return;
    await uploadPolicyDoc(id, file);
    await refresh(search);
  }

  if (!ready) {
    return (
      <div style={styles.center}>
        <p className="mono">Checking admin access…</p>
      </div>
    );
  }

  return (
    <div style={styles.root}>
      {/* Top bar */}
      <header style={styles.topbar}>
        <div style={styles.brand}>
          <BrandLogo size={26} />
          <span style={styles.brandName}>SnapKYC</span>
          <span className="mono" style={styles.badge}>
            admin
          </span>
        </div>
        <div style={{ display: "flex", gap: "0.6rem", alignItems: "center" }}>
          <Link href="/" className="mono" style={styles.homeLink}>
            View site ↗
          </Link>
          <button
            className="secondary"
            onClick={() => {
              logout();
              router.push("/admin/login");
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      {/* Tabs */}
      <div style={styles.tabs}>
        <button
          onClick={() => setTab("customers")}
          style={{ ...styles.tab, ...(tab === "customers" ? styles.tabActive : null) }}
        >
          Customers
        </button>
        <button
          onClick={() => setTab("reports")}
          style={{ ...styles.tab, ...(tab === "reports" ? styles.tabActive : null) }}
        >
          Verifications
        </button>
        <button
          onClick={() => setTab("guardrails")}
          style={{ ...styles.tab, ...(tab === "guardrails" ? styles.tabActive : null) }}
        >
          Guardrails
        </button>
      </div>

      {tab === "reports" && (
        <>
          <div style={styles.headRow}>
            <div>
              <p className="eyebrow">verification reports</p>
              <h1 style={styles.h1}>All verifications</h1>
            </div>
          </div>
          <ReportsPanel />
        </>
      )}

      {tab === "guardrails" && (
        <>
          <div style={styles.headRow}>
            <div>
              <p className="eyebrow">policy Q&amp;A rules</p>
              <h1 style={styles.h1}>Guardrails</h1>
            </div>
          </div>
          <GuardrailsPanel />
        </>
      )}

      {/* Heading + actions */}
      {tab === "customers" && (
      <>
      <div style={styles.headRow}>
        <div>
          <p className="eyebrow">customer directory</p>
          <h1 style={styles.h1}>
            Customers <span style={styles.count}>{customers.length}</span>
          </h1>
        </div>
        <div style={styles.actions}>
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              void refresh(e.target.value);
            }}
            placeholder="Search name / mobile / email"
            style={styles.searchInput}
          />
          <button onClick={openCreate} style={styles.createBtn}>
            + Create customer
          </button>
        </div>
      </div>

      {/* Table */}
      <div style={styles.tableCard}>
        {customers.length === 0 ? (
          <div style={styles.empty}>
            <p style={styles.emptyText}>
              {search ? "No customers match your search." : "No customers onboarded yet."}
            </p>
            {!search && (
              <button onClick={openCreate} className="secondary">
                Onboard your first customer
              </button>
            )}
          </div>
        ) : (
          <div style={styles.tableScroll}>
            <table style={styles.table}>
              <thead>
                <tr>
                  <th style={styles.th}>Name</th>
                  <th style={styles.th}>Mobile</th>
                  <th style={styles.th}>Email</th>
                  <th style={styles.th}>DOB</th>
                  <th style={styles.th}>Docs</th>
                  <th style={{ ...styles.th, textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.id} style={styles.tr}>
                    <td style={{ ...styles.td, fontWeight: 700 }}>{c.name}</td>
                    <td style={{ ...styles.td, fontFamily: "var(--font-mono)" }}>{c.mobile}</td>
                    <td style={styles.td}>{c.email || <span style={styles.dash}>—</span>}</td>
                    <td style={styles.td}>{c.dob || <span style={styles.dash}>—</span>}</td>
                    <td style={styles.td}>
                      {c.policy_docs.length === 0 ? (
                        <span style={styles.pill}>none</span>
                      ) : (
                        <div style={styles.docChips}>
                          {c.policy_docs.map((d) => (
                            <button
                              key={d.id}
                              onClick={() => openPolicyDoc(c.id, d.id)}
                              style={styles.docChip}
                              title={`View ${d.filename}`}
                            >
                              📄 {d.filename.length > 18 ? d.filename.slice(0, 16) + "…" : d.filename}
                            </button>
                          ))}
                        </div>
                      )}
                    </td>
                    <td style={{ ...styles.td, textAlign: "right", whiteSpace: "nowrap" }}>
                      <label style={styles.linkBtn}>
                        + Doc
                        <input
                          type="file"
                          style={{ display: "none" }}
                          onChange={(e) => onUpload(c.id, e.target.files?.[0] ?? null)}
                        />
                      </label>
                      <button
                        className="ghost"
                        onClick={() => setPivcFor(c)}
                        style={styles.pivcBtn}
                        title="Declarations read back on the verification call"
                      >
                        {c.pivc?.product_name?.trim()
                          ? "Call details"
                          : "Call details ·  set up"}
                      </button>
                      <button
                        className="ghost"
                        onClick={() => onDelete(c.id, c.name)}
                        style={styles.deleteBtn}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </>
      )}

      {/* Create modal */}
      {pivcFor && (
        <PivcProfilePanel
          customer={pivcFor}
          onClose={() => setPivcFor(null)}
          onSaved={(updated) => {
            setCustomers((list) =>
              list.map((c) => (c.id === updated.id ? updated : c)),
            );
            setPivcFor(null);
          }}
        />
      )}

      {showCreate && tab === "customers" && (
        <div style={styles.overlay} onClick={() => !busy && setShowCreate(false)}>
          <div style={styles.modal} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHead}>
              <h2 style={styles.h2}>Onboard a customer</h2>
              <button className="ghost" onClick={() => setShowCreate(false)} aria-label="Close">
                ✕
              </button>
            </div>
            <form onSubmit={onboard} style={styles.form}>
              <div style={styles.formGrid}>
                <div style={styles.field}>
                  <label style={styles.label}>Full name *</label>
                  <input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Arjun Sharma"
                    autoFocus
                  />
                </div>
                <div style={styles.field}>
                  <label style={styles.label}>Mobile number *</label>
                  <input
                    type="tel"
                    value={form.mobile}
                    onChange={(e) => setForm({ ...form, mobile: e.target.value })}
                    placeholder="9876543210"
                  />
                </div>
                <div style={styles.field}>
                  <label style={styles.label}>Email</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    placeholder="name@example.com"
                  />
                </div>
                <div style={styles.field}>
                  <label style={styles.label}>Date of birth</label>
                  <input
                    type="date"
                    value={form.dob}
                    onChange={(e) => setForm({ ...form, dob: e.target.value })}
                  />
                </div>
              </div>
              <label style={styles.label}>Address</label>
              <textarea
                value={form.address}
                onChange={(e) => setForm({ ...form, address: e.target.value })}
                placeholder="Residential address"
                rows={2}
                style={styles.textarea}
              />
              <label style={styles.label}>Policy document (optional)</label>
              <label style={styles.dropzone}>
                <input
                  type="file"
                  accept=".pdf,image/*"
                  style={{ display: "none" }}
                  onChange={(e) => setPendingDoc(e.target.files?.[0] ?? null)}
                />
                {pendingDoc ? (
                  <span style={styles.dropzonePicked}>
                    📄 {pendingDoc.name}
                    <span style={styles.dropzoneChange}>Change</span>
                  </span>
                ) : (
                  <span style={styles.dropzoneEmpty}>
                    <span style={styles.dropzoneIcon}>⬆</span>
                    <span>
                      <strong>Choose a file</strong> or drag it here
                      <span style={styles.dropzoneHint}>PDF or image, up to 50 MB</span>
                    </span>
                  </span>
                )}
              </label>
              {error && <p style={styles.formError}>{error}</p>}
              <div style={styles.modalActions}>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setShowCreate(false)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button type="submit" disabled={busy} style={styles.createBtn}>
                  {busy ? "Onboarding…" : "Onboard customer"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: { minHeight: "100dvh", padding: "1.5rem", maxWidth: 1120, margin: "0 auto" },
  center: {
    minHeight: "100dvh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  topbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: "1.1rem",
    borderBottom: "1px solid var(--line)",
    flexWrap: "wrap",
    gap: "0.75rem",
  },
  brand: { display: "flex", alignItems: "center", gap: "0.55rem" },
  logo: { position: "relative", display: "inline-block", width: 28, height: 18 },
  logoGlow: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 12,
    height: 18,
    borderRadius: 4,
    opacity: 0.85,
    mixBlendMode: "multiply",
  },
  brandName: { fontWeight: 800, fontSize: "1.1rem", letterSpacing: "-0.02em" },
  badge: {
    fontSize: "0.62rem",
    fontWeight: 700,
    color: "var(--primary-ink)",
    background: "rgba(34,51,230,0.1)",
    padding: "0.15rem 0.5rem",
    borderRadius: 999,
    textTransform: "uppercase",
    letterSpacing: "0.05em",
  },
  homeLink: { color: "var(--ink-soft)", fontSize: "0.85rem" },

  tabs: {
    display: "flex",
    gap: "0.4rem",
    marginTop: "1.25rem",
    borderBottom: "1px solid var(--line)",
  },
  tab: {
    background: "transparent",
    border: "none",
    borderBottom: "2px solid transparent",
    borderRadius: 0,
    color: "var(--ink-soft)",
    fontWeight: 700,
    padding: "0.6rem 0.9rem",
  },
  tabActive: { color: "var(--primary-ink)", borderBottomColor: "var(--primary)" },
  headRow: {
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: "1rem",
    flexWrap: "wrap",
    margin: "1.5rem 0 1rem",
  },
  h1: { fontSize: "1.8rem", margin: "0.2rem 0 0" },
  count: {
    fontSize: "1rem",
    fontWeight: 700,
    color: "var(--primary-ink)",
    background: "rgba(34,51,230,0.1)",
    padding: "0.1rem 0.6rem",
    borderRadius: 999,
    marginLeft: "0.4rem",
    verticalAlign: "middle",
  },
  actions: { display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" },
  searchInput: { width: 240, maxWidth: "60vw", fontSize: "0.9rem", padding: "0.6rem 0.8rem" },
  createBtn: {
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    boxShadow: "0 6px 18px rgba(34,51,230,0.25)",
    whiteSpace: "nowrap",
  },

  tableCard: {
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-sm)",
  },
  tableScroll: { overflowX: "auto" },
  table: { width: "100%", borderCollapse: "collapse", minWidth: 620 },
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
  td: { padding: "0.85rem 1rem", fontSize: "0.9rem", verticalAlign: "middle" },
  dash: { color: "var(--ink-faint)" },
  pill: {
    fontSize: "0.78rem",
    fontWeight: 700,
    padding: "0.1rem 0.55rem",
    borderRadius: 999,
    background: "var(--cream-soft)",
    color: "var(--ink-faint)",
    border: "1px solid var(--line)",
  },
  pillOk: {
    fontSize: "0.78rem",
    fontWeight: 700,
    padding: "0.1rem 0.55rem",
    borderRadius: 999,
    background: "var(--success-bg)",
    color: "var(--success)",
  },
  docChips: { display: "flex", flexWrap: "wrap", gap: "0.35rem" },
  docChip: {
    fontSize: "0.76rem",
    fontWeight: 600,
    padding: "0.25rem 0.6rem",
    borderRadius: 999,
    background: "var(--success-bg)",
    color: "var(--success)",
    border: "1px solid rgba(21,138,76,0.25)",
    cursor: "pointer",
  },
  dropzone: {
    display: "block",
    border: "1.5px dashed var(--line-strong)",
    borderRadius: "var(--radius-sm)",
    padding: "1rem",
    cursor: "pointer",
    background: "var(--cream-soft)",
    transition: "border-color 0.15s ease",
  },
  dropzoneEmpty: {
    display: "flex",
    alignItems: "center",
    gap: "0.8rem",
    color: "var(--ink-soft)",
    fontSize: "0.9rem",
  },
  dropzoneIcon: {
    width: 34,
    height: 34,
    borderRadius: 8,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "rgba(34,51,230,0.1)",
    color: "var(--primary-ink)",
    fontSize: "1.1rem",
    flexShrink: 0,
  },
  dropzoneHint: {
    display: "block",
    fontSize: "0.75rem",
    color: "var(--ink-faint)",
    marginTop: "0.15rem",
  },
  dropzonePicked: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.8rem",
    fontSize: "0.9rem",
    fontWeight: 600,
    color: "var(--ink)",
    wordBreak: "break-all",
  },
  dropzoneChange: {
    fontSize: "0.75rem",
    fontWeight: 700,
    color: "var(--primary-ink)",
    flexShrink: 0,
  },
  linkBtn: {
    display: "inline-block",
    fontSize: "0.8rem",
    fontWeight: 600,
    padding: "0.35rem 0.7rem",
    borderRadius: 999,
    border: "1.5px solid var(--line-strong)",
    cursor: "pointer",
    marginRight: "0.4rem",
  },
  pivcBtn: {
    fontSize: "0.8rem",
    color: "var(--primary-ink)",
    whiteSpace: "nowrap",
  },
  deleteBtn: { color: "var(--danger)", fontSize: "0.85rem", padding: "0.35rem 0.6rem" },
  empty: { padding: "3rem 1rem", textAlign: "center" },
  emptyText: { color: "var(--ink-soft)", marginBottom: "1rem" },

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
    maxWidth: 560,
    background: "var(--surface)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-md)",
    padding: "1.5rem",
    maxHeight: "90vh",
    overflowY: "auto",
  },
  modalHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: "1rem",
  },
  h2: { fontSize: "1.25rem", margin: 0 },
  form: { display: "flex", flexDirection: "column", gap: "0.5rem" },
  formGrid: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "0.5rem 1rem",
  },
  field: { display: "flex", flexDirection: "column", gap: "0.3rem" },
  label: { fontSize: "0.76rem", color: "var(--ink-soft)", marginTop: "0.4rem", fontWeight: 600 },
  textarea: {
    font: "inherit",
    padding: "0.8rem 1rem",
    borderRadius: "var(--radius-sm)",
    border: "1.5px solid var(--line-strong)",
    background: "var(--surface)",
    color: "var(--ink)",
    resize: "vertical",
  },
  formError: {
    color: "var(--danger)",
    fontSize: "0.85rem",
    background: "var(--danger-bg)",
    padding: "0.5rem 0.7rem",
    borderRadius: "var(--radius-sm)",
    margin: "0.5rem 0 0",
  },
  modalActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: "0.6rem",
    marginTop: "1.2rem",
  },
};
