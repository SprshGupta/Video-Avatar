"use client";

import { useMemo, useState } from "react";
import {
  Customer,
  EMPTY_PIVC,
  PivcProfile,
  updatePivcProfile,
} from "../lib/admin";

/** Fields the verification call cannot run without.
 *
 *  Mirrors the backend's `pivc_available()`: a product name, plus at least two
 *  identity answers (DOB comes from the customer record, so nominee and
 *  father/spouse are what this form contributes). Shown live so an admin knows
 *  whether a call is possible before saving, rather than discovering it when a
 *  session silently falls back to the old flow. */
function readiness(customer: Customer, draft: PivcProfile) {
  const identity = [
    customer.dob?.trim() ? "date of birth" : null,
    draft.nominee_name?.trim() ? "nominee" : null,
    draft.father_name?.trim() || draft.spouse_name?.trim()
      ? "father / spouse"
      : null,
  ].filter(Boolean) as string[];

  const missing: string[] = [];
  if (!draft.product_name?.trim()) missing.push("Product name");
  if (identity.length < 2) {
    missing.push(
      `at least 2 identity answers (have ${identity.length}: ${
        identity.join(", ") || "none"
      })`,
    );
  }
  return { ready: missing.length === 0, missing, identity };
}

interface Props {
  customer: Customer;
  onClose: () => void;
  onSaved: (updated: Customer) => void;
}

/** Editor for the declarations the verification call reads back.
 *
 *  These come from the proposal form, not the policy document, so they have to
 *  be entered by hand. Every value is spoken verbatim — the placeholders show
 *  the expected shape ("Rs. 1,00,897", not 100897). */
export default function PivcProfilePanel({ customer, onClose, onSaved }: Props) {
  const [draft, setDraft] = useState<PivcProfile>({
    ...EMPTY_PIVC,
    ...(customer.pivc ?? {}),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const status = useMemo(() => readiness(customer, draft), [customer, draft]);

  const set = (key: keyof PivcProfile) => (value: string) =>
    setDraft((d) => ({ ...d, [key]: value }));

  async function save() {
    setBusy(true);
    setError("");
    const res = await updatePivcProfile(customer.id, draft);
    setBusy(false);
    if (!res.ok || !res.customer) {
      setError(res.error ?? "Could not save.");
      return;
    }
    onSaved(res.customer);
  }

  return (
    <div style={styles.overlay} onClick={() => !busy && onClose()}>
      <div style={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div style={styles.head}>
          <div>
            <p className="eyebrow">verification call</p>
            <h2 style={styles.h2}>{customer.name}</h2>
          </div>
          <button className="ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <p style={styles.intro}>
          Values the assistant reads back on the call. They come from the
          proposal form, not the policy document, and are spoken exactly as
          typed.
        </p>

        <div
          style={{
            ...styles.status,
            ...(status.ready ? styles.statusOk : styles.statusWarn),
          }}
        >
          {status.ready ? (
            <span>✓ Ready — a verification call can run for this customer.</span>
          ) : (
            <span>
              Not ready. Still needed: {status.missing.join("; ")}. Until then
              this customer falls back to the policy-question flow.
            </span>
          )}
        </div>

        <Section title="Identity checks">
          <p style={styles.hint}>
            The call asks these and stops once <strong>two</strong> are answered
            correctly. Date of birth comes from the customer record
            {customer.dob?.trim() ? ` (${customer.dob})` : " — not set"}.
          </p>
          <Field
            label="Nominee name"
            value={draft.nominee_name ?? ""}
            onChange={set("nominee_name")}
            placeholder="Pooja Singh"
          />
          <Field
            label="Father's name"
            value={draft.father_name ?? ""}
            onChange={set("father_name")}
            placeholder="Mohan Sharma"
          />
          <Field
            label="Spouse's name"
            value={draft.spouse_name ?? ""}
            onChange={set("spouse_name")}
            placeholder="Either father or spouse is accepted"
          />
        </Section>

        <Section title="Product declarations">
          <p style={styles.hint}>
            Read back for the customer to confirm or dispute. A declaration with
            a missing value is skipped rather than asked with a blank.
          </p>
          <Field
            label="Product name"
            value={draft.product_name ?? ""}
            onChange={set("product_name")}
            placeholder="Total Protection Term Plan"
          />
          <Field
            label="Annual income"
            value={draft.annual_income ?? ""}
            onChange={set("annual_income")}
            placeholder="Rs. 7,00,000"
          />
          <Field
            label="Annual premium"
            value={draft.annual_premium ?? ""}
            onChange={set("annual_premium")}
            placeholder="Rs. 1,00,897"
          />
          <Field
            label="Premium term (years)"
            value={draft.premium_term_years ?? ""}
            onChange={set("premium_term_years")}
            placeholder="5"
          />
          <Field
            label="Maturity (years)"
            value={draft.maturity_years ?? ""}
            onChange={set("maturity_years")}
            placeholder="15"
          />
          <Field
            label="Occupation"
            value={draft.occupation ?? ""}
            onChange={set("occupation")}
            placeholder="Self-Employed"
          />
        </Section>

        <Section title="Form of address">
          <p style={styles.hint}>
            Chooses “Sir / Mr.” or “Ma’am / Mrs.”. Leave blank if you are not
            certain — the script then omits the title rather than guessing.
          </p>
          <label style={styles.row}>
            <span style={styles.label}>Gender</span>
            <select
              value={draft.gender ?? ""}
              onChange={(e) => set("gender")(e.target.value)}
              style={styles.input}
            >
              <option value="">Not specified</option>
              <option value="male">Male (Sir / Mr.)</option>
              <option value="female">Female (Ma’am / Mrs.)</option>
            </select>
          </label>
        </Section>

        {error && <p style={styles.error}>{error}</p>}

        <div style={styles.actions}>
          <button className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button onClick={() => void save()} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div style={styles.section}>
      <h3 style={styles.sectionTitle}>{title}</h3>
      {children}
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label style={styles.row}>
      <span style={styles.label}>{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        style={styles.input}
      />
    </label>
  );
}

const styles: Record<string, React.CSSProperties> = {
  overlay: {
    position: "fixed",
    inset: 0,
    background: "rgba(23,21,13,0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "1.5rem",
    zIndex: 60,
    backdropFilter: "blur(2px)",
  },
  modal: {
    width: "100%",
    maxWidth: 560,
    maxHeight: "90vh",
    overflowY: "auto",
    background: "var(--surface)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-md)",
    padding: "1.5rem",
  },
  head: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  h2: { fontSize: "1.25rem", margin: 0 },
  intro: {
    fontSize: "0.86rem",
    color: "var(--ink-soft)",
    margin: "0.4rem 0 0.9rem",
  },
  status: {
    padding: "0.6rem 0.8rem",
    borderRadius: "var(--radius-sm)",
    fontSize: "0.84rem",
    lineHeight: 1.45,
    marginBottom: "0.4rem",
  },
  statusOk: { background: "var(--success-bg)", color: "var(--success)" },
  statusWarn: { background: "rgba(168,106,18,0.12)", color: "var(--warn)" },
  section: { marginTop: "1.2rem" },
  sectionTitle: { fontSize: "0.95rem", margin: "0 0 0.3rem" },
  hint: {
    fontSize: "0.8rem",
    color: "var(--ink-faint)",
    margin: "0 0 0.6rem",
    lineHeight: 1.45,
  },
  row: {
    display: "grid",
    gridTemplateColumns: "minmax(140px, 34%) 1fr",
    gap: "0.7rem",
    alignItems: "center",
    marginBottom: "0.5rem",
  },
  label: { fontSize: "0.85rem", color: "var(--ink-soft)" },
  input: { width: "100%" },
  error: { color: "var(--danger)", fontSize: "0.86rem", margin: "0.8rem 0 0" },
  actions: {
    display: "flex",
    gap: "0.6rem",
    justifyContent: "flex-end",
    marginTop: "1.3rem",
  },
};
