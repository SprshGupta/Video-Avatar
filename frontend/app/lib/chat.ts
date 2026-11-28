// Client for the conversational LLM (/api/kyc/chat). Returns the line the
// avatar should speak. The KYC flow itself stays driven by the state machine;
// this only produces natural language (greeting + contextual Q&A).

import { API_BASE_URL } from "../components/constants";
import { authHeader } from "./auth";

export interface ChatTurn {
  role: "avatar" | "user";
  text: string;
}

export interface ChatReply {
  speech: string;
  done: boolean;
}

export async function chat(params: {
  currentStep: string;
  userContext: Record<string, unknown>;
  history: ChatTurn[];
  userMessage?: string;
  /** When set, the backend loads the customer's full record (and, for the
   *  policy step, the policy text) server-side to personalize the reply. */
  customerName?: string;
  /** Selected sample policy PDF — drives the policy discussion when set. */
  docId?: string;
  /** Session language ("hi" | "en"); backend replies in it. */
  language?: string;
}): Promise<ChatReply> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/kyc/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({
        current_step: params.currentStep,
        user_context: params.userContext,
        history: params.history.slice(-12),
        user_message: params.userMessage ?? null,
        customer_name: params.customerName ?? null,
        doc_id: params.docId ?? null,
        language: params.language ?? null,
      }),
    });
    if (!res.ok) throw new Error(`chat ${res.status}`);
    const data = await res.json();
    return {
      speech: typeof data.speech === "string" ? data.speech : "",
      done: Boolean(data.done),
    };
  } catch {
    return { speech: "", done: false }; // caller falls back to a scripted line
  }
}

export interface PolicyDocItem {
  id: string;
  name: string;
  size: number;
}

/** List the sample policy PDFs bundled on the backend (backend/app/docs). */
export async function listPolicyDocs(): Promise<PolicyDocItem[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/kyc/policy-docs`);
    if (!res.ok) return [];
    const d = await res.json();
    return Array.isArray(d.docs) ? d.docs : [];
  } catch {
    return [];
  }
}

export function policyDocDownloadUrl(id: string): string {
  return `${API_BASE_URL}/api/kyc/policy-docs/${encodeURIComponent(id)}/download`;
}

/** Inline URL for embedding the PDF in an <iframe> (not a forced download). */
export function policyDocViewUrl(id: string): string {
  return `${API_BASE_URL}/api/kyc/policy-docs/${encodeURIComponent(id)}/view`;
}

export interface PolicyResult {
  question: string;
  answer: string;
  correct: boolean;
  expected: string;
}

/** Persist the conversation transcript + graded answers to the session, so the
 *  admin verification report can show them. */
export async function saveReportData(
  sessionId: string,
  data: { transcript: { kind: string; text: string }[]; policy_results: PolicyResult[] },
): Promise<void> {
  try {
    await fetch(`${API_BASE_URL}/api/kyc/session/${sessionId}/report-data`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(data),
    });
  } catch {
    /* best-effort */
  }
}

/** Grade the customer's policy answers against the selected document. */
export async function gradePolicyAnswers(params: {
  docId?: string;
  name?: string;
  qa: { question: string; answer: string }[];
  language?: string;
}): Promise<PolicyResult[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/kyc/policy-grade`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({
        doc_id: params.docId ?? null,
        name: params.name ?? null,
        qa: params.qa,
        language: params.language ?? null,
      }),
    });
    if (!res.ok) return [];
    const d = await res.json();
    return Array.isArray(d.results) ? d.results : [];
  } catch {
    return [];
  }
}

/** The curated, document-grounded questions the avatar asks (verbatim), from
 *  the selected sample PDF (or the customer's onboarded doc). */
export async function getPolicyQuestions(
  docId?: string,
  name?: string,
  language?: string,
): Promise<{ summary: string; questions: string[] }> {
  try {
    const p = new URLSearchParams();
    if (docId) p.set("doc_id", docId);
    if (name) p.set("name", name);
    if (language) p.set("language", language);
    const res = await fetch(`${API_BASE_URL}/api/kyc/policy-questions?${p.toString()}`);
    if (!res.ok) return { summary: "", questions: [] };
    const d = await res.json();
    return {
      summary: d.summary || "",
      questions: Array.isArray(d.questions) ? d.questions : [],
    };
  } catch {
    return { summary: "", questions: [] };
  }
}

/** Fire-and-forget: ask the backend to pre-build the brief for a doc. */
export function warmPolicyDoc(id: string): void {
  fetch(`${API_BASE_URL}/api/kyc/policy-docs/${encodeURIComponent(id)}/warm`).catch(
    () => {},
  );
}

/** Look up a customer by name at the start of KYC. Only the first name (and
 *  whether a policy exists) comes back; the record stays server-side. */
export async function lookupCustomer(
  name: string,
): Promise<{ found: boolean; firstName?: string; hasPolicy?: boolean }> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/api/kyc/customer-lookup?name=${encodeURIComponent(name)}`,
    );
    if (!res.ok) return { found: false };
    const d = await res.json();
    return { found: Boolean(d.found), firstName: d.first_name, hasPolicy: Boolean(d.has_policy) };
  } catch {
    return { found: false };
  }
}
