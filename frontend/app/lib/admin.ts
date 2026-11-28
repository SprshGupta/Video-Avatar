"use client";

// Admin API client for the customer directory. All calls send the admin Bearer
// token; the backend enforces the admin role.

import { API_BASE_URL } from "../components/constants";
import { authHeader } from "./auth";

export interface PolicyDoc {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  uploaded_at: string;
}

/** Declarations the Pre-Issuance Verification Call reads back to the customer.
 *
 *  These come from the proposal form, NOT the policy PDF, so they cannot be
 *  extracted — an admin enters them. Values are display strings and are spoken
 *  verbatim, so "Rs. 1,00,897" is read exactly as typed. */
export interface PivcProfile {
  /** "male" | "female" | "" — drives Sir/Ma'am and Mr./Mrs. Left blank when
   *  unknown, in which case the script omits the title rather than guessing. */
  gender?: string | null;
  nominee_name?: string | null;
  father_name?: string | null;
  spouse_name?: string | null;
  product_name?: string | null;
  annual_income?: string | null;
  annual_premium?: string | null;
  premium_term_years?: string | null;
  maturity_years?: string | null;
  occupation?: string | null;
}

export const EMPTY_PIVC: PivcProfile = {
  gender: "",
  nominee_name: "",
  father_name: "",
  spouse_name: "",
  product_name: "",
  annual_income: "",
  annual_premium: "",
  premium_term_years: "",
  maturity_years: "",
  occupation: "",
};

export interface Customer {
  id: string;
  name: string;
  mobile: string;
  email?: string | null;
  dob?: string | null;
  address?: string | null;
  policy_docs: PolicyDoc[];
  pivc?: PivcProfile | null;
  created_at: string;
}

export interface CustomerInput {
  name: string;
  mobile: string;
  email?: string;
  dob?: string;
  address?: string;
}

// --- Guardrails (constrain the policy questions + answer grading) ---

export type GuardrailScope = "question" | "answer" | "both";

export interface Guardrail {
  id: string;
  scope: GuardrailScope;
  text: string;
  enabled: boolean;
  created_at: string;
  created_by?: string | null;
}

export async function listGuardrails(): Promise<Guardrail[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/guardrails`, {
      headers: { ...authHeader() },
    });
    if (!res.ok) return [];
    return (await res.json()) as Guardrail[];
  } catch {
    return [];
  }
}

export async function createGuardrail(data: {
  scope: GuardrailScope;
  text: string;
}): Promise<{ ok: boolean; guardrail?: Guardrail; error?: string }> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/guardrails`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.detail ?? `Failed (${res.status})` };
    return { ok: true, guardrail: body as Guardrail };
  } catch {
    return { ok: false, error: "Could not reach the server." };
  }
}

export async function updateGuardrail(
  id: string,
  data: { text?: string; enabled?: boolean; scope?: GuardrailScope },
): Promise<{ ok: boolean; guardrail?: Guardrail; error?: string }> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/guardrails/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.detail ?? `Failed (${res.status})` };
    return { ok: true, guardrail: body as Guardrail };
  } catch {
    return { ok: false, error: "Could not reach the server." };
  }
}

export async function deleteGuardrail(id: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/guardrails/${id}`, {
      method: "DELETE",
      headers: { ...authHeader() },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function listCustomers(q = ""): Promise<Customer[]> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/admin/customers${q ? `?q=${encodeURIComponent(q)}` : ""}`,
      { headers: { ...authHeader() } },
    );
    if (!res.ok) return [];
    return (await res.json()) as Customer[];
  } catch {
    return [];
  }
}

/** Save the verification-call declarations for a customer.
 *
 *  A full replace: the form always submits every field, so a merge would make
 *  clearing a value impossible. */
export async function updatePivcProfile(
  customerId: string,
  profile: PivcProfile,
): Promise<{ ok: boolean; customer?: Customer; error?: string }> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/admin/customers/${customerId}/pivc`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...authHeader() },
        body: JSON.stringify(profile),
      },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.detail ?? `Failed (${res.status})` };
    return { ok: true, customer: body as Customer };
  } catch {
    return { ok: false, error: "Network error." };
  }
}

export async function createCustomer(
  data: CustomerInput,
): Promise<{ ok: boolean; customer?: Customer; error?: string }> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/customers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.detail ?? `Failed (${res.status})` };
    return { ok: true, customer: body as Customer };
  } catch {
    return { ok: false, error: "Could not reach the server." };
  }
}

export async function deleteCustomer(id: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/customers/${id}`, {
      method: "DELETE",
      headers: { ...authHeader() },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Open a policy document in a new tab. The download route is admin-only, so
 *  we fetch it with the Bearer token and open the resulting blob. */
export async function openPolicyDoc(customerId: string, docId: string): Promise<void> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/admin/customers/${customerId}/policy-doc/${docId}`,
      { headers: { ...authHeader() } },
    );
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch {
    /* ignore */
  }
}

// --- Verification reports (all sessions) ---

export interface ReportSummary {
  session_id: string;
  status: string;
  state: string;
  user_name: string;
  transaction_id: string | null;
  documents_captured: string[];
  /** Whether the customer ran with the visual avatar. Null for sessions
   *  recorded before this was tracked. */
  avatar_used?: boolean | null;
  /** Call length in seconds. Approximate: a late report-data write nudges it. */
  duration_seconds?: number | null;
  /** Stored report assets: "pan" | "aadhaar" | "selfie" | "video". */
  assets?: string[];
  created_at: string;
  updated_at: string;
}

export interface ReportDetail {
  transaction_id: string;
  user_name: string;
  status: string;
  created_at: string;
  fields: Record<string, { name?: string | null; number?: string | null; dob?: string | null } | null>;
  assets: string[];
  transcript?: { kind: string; text: string }[];
  policy_results?: { question: string; answer: string; correct: boolean; expected: string }[];
}

export async function listReports(): Promise<ReportSummary[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/admin/reports`, {
      headers: { ...authHeader() },
    });
    if (!res.ok) return [];
    return (await res.json()) as ReportSummary[];
  } catch {
    return [];
  }
}

export async function getReport(txn: string): Promise<ReportDetail | null> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/admin/reports/${encodeURIComponent(txn)}`,
      { headers: { ...authHeader() } },
    );
    if (!res.ok) return null;
    return (await res.json()) as ReportDetail;
  } catch {
    return null;
  }
}

/** Fetch a report asset (admin-scoped) as an object URL for <img>/<video>. */
export async function fetchReportAsset(txn: string, kind: string): Promise<string | null> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/admin/reports/${encodeURIComponent(txn)}/asset/${kind}`,
      { headers: { ...authHeader() } },
    );
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}

export async function uploadPolicyDoc(
  id: string,
  file: File,
): Promise<{ ok: boolean; customer?: Customer; error?: string }> {
  try {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(
      `${API_BASE_URL}/api/admin/customers/${id}/policy-doc`,
      { method: "POST", headers: { ...authHeader() }, body: form },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.detail ?? `Failed (${res.status})` };
    return { ok: true, customer: body as Customer };
  } catch {
    return { ok: false, error: "Upload failed." };
  }
}
