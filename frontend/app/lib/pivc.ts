// Client for the Pre-Issuance Verification Call endpoints.
//
// The spoken lines are rendered SERVER-side and fetched here rather than
// duplicated in the frontend: they are compliance copy, and having two copies
// is how the two drift apart. The browser only decides *when* each line is
// spoken, never what it says.

import { API_BASE_URL } from "../components/constants";

/** The lines the app speaks verbatim, keyed by the step they belong to. */
export interface PivcLines {
  greeting: string;
  diligence: string;
  verification_intro: string;
  photo: string;
  next_steps: string;
  otp: string;
  close: string;
}

export interface PivcScript {
  /** False when this customer lacks the declared data a PIVC needs. */
  available: boolean;
  /** Why not — surfaced in the console so a misconfigured record is diagnosable. */
  reasons: string[];
  lines: PivcLines | null;
}

const EMPTY: PivcScript = { available: false, reasons: [], lines: null };

/** Fetch the rendered script. Never throws — an unavailable PIVC just means the
 *  caller runs the existing policy-brief flow instead. */
export async function fetchPivcScript(params: {
  name: string;
  docId?: string | null;
  agentName?: string | null;
}): Promise<PivcScript> {
  try {
    const q = new URLSearchParams({ name: params.name });
    if (params.docId) q.set("doc_id", params.docId);
    if (params.agentName) q.set("agent_name", params.agentName);
    const res = await fetch(`${API_BASE_URL}/api/kyc/pivc/script?${q}`);
    if (!res.ok) return EMPTY;
    const d = await res.json();
    const lines = d?.lines && Object.keys(d.lines).length ? d.lines : null;
    return {
      available: Boolean(d?.available) && lines !== null,
      reasons: Array.isArray(d?.reasons) ? d.reasons : [],
      lines,
    };
  } catch {
    return EMPTY;
  }
}

/** Check the verification-call OTP.
 *
 *  DEMO: the backend compares against a fixed code (PIVC_DEMO_OTP), so this
 *  proves the flow works, not the customer's identity. */
export async function verifyPivcOtp(otp: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/kyc/pivc/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ otp }),
    });
    if (!res.ok) return false;
    const d = await res.json();
    return Boolean(d?.verified);
  } catch {
    return false;
  }
}
