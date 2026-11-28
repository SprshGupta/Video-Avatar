"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import VerifyFlow from "../components/verify/VerifyFlow";

export default function VerifyPage() {
  return (
    <Suspense fallback={<div style={{ padding: "2rem" }}>Loading…</div>}>
      <VerifyEntry />
    </Suspense>
  );
}

function VerifyEntry() {
  const params = useSearchParams();
  // Name may be prefilled from a link (e.g. signup), but the user still enters/
  // confirms it and presses Start on the verify page itself.
  const initialName = (params.get("name") ?? "").trim();
  // ?resume=<session_id> continues an unfinished KYC from the account page.
  const resumeId = (params.get("resume") ?? "").trim() || undefined;
  return <VerifyFlow initialName={initialName} resumeId={resumeId} />;
}
