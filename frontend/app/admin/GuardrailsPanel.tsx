"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Guardrail,
  GuardrailScope,
  createGuardrail,
  deleteGuardrail,
  listGuardrails,
  updateGuardrail,
} from "../lib/admin";

const SCOPE_LABEL: Record<GuardrailScope, string> = {
  question: "Questions",
  answer: "Answers",
  both: "Both",
};

const SCOPE_STYLE: Record<GuardrailScope, React.CSSProperties> = {
  question: { background: "rgba(34,51,230,0.12)", color: "var(--primary-ink)" },
  answer: { background: "rgba(168,106,18,0.14)", color: "var(--warn)" },
  both: { background: "var(--success-bg)", color: "var(--success)" },
};

// Friendly dropdown options (shared by the add form + inline edit).
const SCOPE_OPTIONS: { value: GuardrailScope; label: string }[] = [
  { value: "question", label: "❓  Questions — what & how the avatar asks" },
  { value: "answer", label: "✅  Answers — how spoken answers are graded" },
  { value: "both", label: "🔁  Both — questions & answers" },
];

function fmt(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

export default function GuardrailsPanel() {
  const [items, setItems] = useState<Guardrail[]>([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<GuardrailScope>("question");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Inline editing of an existing guardrail.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editScope, setEditScope] = useState<GuardrailScope>("question");
  const [savingEdit, setSavingEdit] = useState(false);

  const refresh = useCallback(async () => {
    setItems(await listGuardrails());
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const add = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const t = text.trim();
      if (t.length < 3) {
        setError("Guardrail text must be at least 3 characters.");
        return;
      }
      setBusy(true);
      setError("");
      const res = await createGuardrail({ scope, text: t });
      setBusy(false);
      if (!res.ok) {
        setError(res.error ?? "Could not add guardrail.");
        return;
      }
      setText("");
      await refresh();
    },
    [scope, text, refresh],
  );

  const toggle = useCallback(
    async (g: Guardrail) => {
      // Optimistic flip, then persist.
      setItems((prev) =>
        prev.map((x) => (x.id === g.id ? { ...x, enabled: !x.enabled } : x)),
      );
      const res = await updateGuardrail(g.id, { enabled: !g.enabled });
      if (!res.ok) await refresh(); // revert to server truth on failure
    },
    [refresh],
  );

  const remove = useCallback(
    async (g: Guardrail) => {
      if (!confirm(`Delete this guardrail?\n\n"${g.text}"`)) return;
      const ok = await deleteGuardrail(g.id);
      if (ok) setItems((prev) => prev.filter((x) => x.id !== g.id));
      else await refresh();
    },
    [refresh],
  );

  const startEdit = useCallback((g: Guardrail) => {
    setEditingId(g.id);
    setEditText(g.text);
    setEditScope(g.scope);
    setError("");
  }, []);

  const cancelEdit = useCallback(() => {
    setEditingId(null);
    setEditText("");
  }, []);

  const saveEdit = useCallback(
    async (g: Guardrail) => {
      const t = editText.trim();
      if (t.length < 3) {
        setError("Guardrail text must be at least 3 characters.");
        return;
      }
      setSavingEdit(true);
      setError("");
      const res = await updateGuardrail(g.id, { text: t, scope: editScope });
      setSavingEdit(false);
      if (!res.ok) {
        setError(res.error ?? "Could not update guardrail.");
        return;
      }
      setEditingId(null);
      setEditText("");
      await refresh();
    },
    [editText, editScope, refresh],
  );

  return (
    <div style={styles.wrap}>
      <p style={styles.intro}>
        Guardrails are rules the assistant must follow during the policy
        discussion. <strong>Questions</strong> rules constrain what/how the
        avatar asks; <strong>Answers</strong> rules constrain how spoken answers
        are graded. They are injected into the model prompts at runtime.
      </p>

      <form style={styles.form} onSubmit={add}>
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value as GuardrailScope)}
          style={styles.select}
          aria-label="Guardrail applies to"
        >
          {SCOPE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. Never ask for the customer's full account number."
          aria-label="Guardrail rule"
          maxLength={500}
          rows={3}
          style={styles.textarea}
        />
        <button
          type="submit"
          className="secondary"
          style={styles.addBtn}
          disabled={busy || text.trim().length < 3}
        >
          {busy ? "Adding…" : "+ Add guardrail"}
        </button>
      </form>
      {error && <p style={styles.error}>{error}</p>}

      {loading ? (
        <p style={styles.muted}>Loading guardrails…</p>
      ) : (
        <div style={styles.tableCard}>
          {items.length === 0 ? (
            <div style={styles.empty}>
              No guardrails yet. Add one above to constrain the policy Q&amp;A.
            </div>
          ) : (
            <div style={styles.scroll}>
              <table style={styles.table}>
                <thead>
                  <tr>
                    <th style={{ ...styles.th, width: 96 }}>Applies to</th>
                    <th style={styles.th}>Rule</th>
                    <th style={{ ...styles.th, width: 90 }}>Active</th>
                    <th style={{ ...styles.th, width: 110 }}>Added</th>
                    <th style={{ ...styles.th, width: 150, textAlign: "right" }}></th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((g) => {
                    const editing = editingId === g.id;
                    return (
                      <tr key={g.id} style={styles.tr}>
                        <td style={styles.td}>
                          {editing ? (
                            <select
                              value={editScope}
                              onChange={(e) => setEditScope(e.target.value as GuardrailScope)}
                              style={{ ...styles.select, minWidth: 210, width: "100%" }}
                              aria-label="Applies to"
                            >
                              {SCOPE_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span style={{ ...styles.tag, ...SCOPE_STYLE[g.scope] }}>
                              {SCOPE_LABEL[g.scope]}
                            </span>
                          )}
                        </td>
                        <td
                          style={{
                            ...styles.td,
                            opacity: g.enabled || editing ? 1 : 0.5,
                            textDecoration: g.enabled || editing ? "none" : "line-through",
                          }}
                        >
                          {editing ? (
                            <input
                              type="text"
                              value={editText}
                              onChange={(e) => setEditText(e.target.value)}
                              maxLength={500}
                              aria-label="Edit guardrail rule"
                              style={{ ...styles.input, minWidth: 0, width: "100%" }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void saveEdit(g);
                                if (e.key === "Escape") cancelEdit();
                              }}
                              autoFocus
                            />
                          ) : (
                            g.text
                          )}
                        </td>
                        <td style={styles.td}>
                          <button
                            onClick={() => void toggle(g)}
                            disabled={editing}
                            style={{
                              ...styles.switch,
                              background: g.enabled ? "var(--success)" : "var(--line)",
                              opacity: editing ? 0.4 : 1,
                            }}
                            role="switch"
                            aria-checked={g.enabled}
                            aria-label={g.enabled ? "Disable" : "Enable"}
                            title={g.enabled ? "Enabled — click to disable" : "Disabled — click to enable"}
                          >
                            <span
                              style={{
                                ...styles.knob,
                                transform: g.enabled ? "translateX(16px)" : "translateX(0)",
                              }}
                            />
                          </button>
                        </td>
                        <td style={{ ...styles.td, color: "var(--ink-soft)", fontSize: "0.82rem" }}>
                          {fmt(g.created_at)}
                        </td>
                        <td style={{ ...styles.td, textAlign: "right", whiteSpace: "nowrap" }}>
                          {editing ? (
                            <>
                              <button
                                className="secondary"
                                style={styles.saveBtn}
                                onClick={() => void saveEdit(g)}
                                disabled={savingEdit || editText.trim().length < 3}
                              >
                                {savingEdit ? "Saving…" : "Save"}
                              </button>
                              <button
                                className="ghost"
                                style={styles.cancelBtn}
                                onClick={cancelEdit}
                                disabled={savingEdit}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                className="ghost"
                                style={styles.editBtn}
                                onClick={() => startEdit(g)}
                                aria-label="Edit guardrail"
                              >
                                Edit
                              </button>
                              <button
                                className="ghost"
                                style={styles.deleteBtn}
                                onClick={() => void remove(g)}
                                aria-label="Delete guardrail"
                              >
                                Delete
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  wrap: { display: "flex", flexDirection: "column", gap: "1rem" },
  intro: { color: "var(--ink-soft)", fontSize: "0.9rem", lineHeight: 1.5, margin: 0, maxWidth: 760 },
  form: { display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "flex-start" },
  select: {
    fontSize: "0.9rem",
    fontWeight: 600,
    color: "var(--ink)",
    padding: "0.6rem 2rem 0.6rem 0.8rem",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--line)",
    background: "var(--surface)",
    cursor: "pointer",
    // Hide the native arrow and draw a consistent chevron across browsers.
    WebkitAppearance: "none",
    MozAppearance: "none",
    appearance: "none",
    backgroundImage:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23808080' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E\")",
    backgroundRepeat: "no-repeat",
    backgroundPosition: "right 0.7rem center",
  },
  input: {
    flex: 1,
    minWidth: 240,
    fontSize: "0.9rem",
    padding: "0.6rem 0.8rem",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--line)",
    background: "var(--surface)",
  },
  textarea: {
    flex: 1,
    minWidth: 300,
    minHeight: 84,
    fontSize: "0.9rem",
    lineHeight: 1.5,
    padding: "0.6rem 0.8rem",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--line)",
    background: "var(--surface)",
    resize: "vertical",
    fontFamily: "inherit",
  },
  addBtn: { fontSize: "0.9rem", whiteSpace: "nowrap" },
  error: { color: "var(--danger)", fontSize: "0.85rem", margin: 0 },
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
    whiteSpace: "nowrap",
  },
  empty: { padding: "2.5rem 1rem", textAlign: "center", color: "var(--ink-soft)" },
  switch: {
    width: 36,
    height: 20,
    borderRadius: 999,
    border: "none",
    padding: 2,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    transition: "background 0.15s",
  },
  knob: {
    width: 16,
    height: 16,
    borderRadius: "50%",
    background: "#fff",
    display: "block",
    boxShadow: "0 1px 2px rgba(0,0,0,0.3)",
    transition: "transform 0.15s",
  },
  editBtn: { fontSize: "0.82rem", padding: "0.3rem 0.6rem" },
  deleteBtn: { color: "var(--danger)", fontSize: "0.82rem", padding: "0.3rem 0.6rem" },
  saveBtn: { fontSize: "0.82rem", padding: "0.3rem 0.7rem" },
  cancelBtn: { fontSize: "0.82rem", padding: "0.3rem 0.6rem" },
};
