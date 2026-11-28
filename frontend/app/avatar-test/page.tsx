"use client";

// TEMPORARY Phase 3 test harness for the LiveAvatar integration.
// It is intentionally separate from the main flow (Phase 4 wires the avatar
// into the state machine). Visit /avatar-test to verify:
//   - the avatar renders and speaks a scripted line
//   - the PIP toggle works
//   - no HeyGen key appears in any browser network call
//   - the session closes when you leave the page

import { useRef, useState } from "react";
import type { AvatarView } from "../components/Avatar";
import VoiceAvatar, { VoiceAvatarHandle } from "../components/VoiceAvatar";

const SAMPLE_LINE =
  "Hello! I am your SnapKYC assistant. This is a test of scripted speech.";

export default function AvatarTestPage() {
  const avatarRef = useRef<VoiceAvatarHandle>(null);
  const [view, setView] = useState<AvatarView>("center");
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>("");
  const [stopped, setStopped] = useState(false);
  const [line, setLine] = useState(SAMPLE_LINE);

  return (
    <main style={styles.main}>
      <h1>Avatar Test (Phase 3)</h1>
      <p style={styles.dim}>
        Temporary harness. Requires the backend running with a valid
        LIVEAVATAR_API_KEY + LIVEAVATAR_AVATAR_ID.
      </p>

      {error && <p style={styles.error}>Error: {error}</p>}

      <div style={styles.controls}>
        <input
          type="text"
          value={line}
          onChange={(e) => setLine(e.target.value)}
          style={{ flex: 1, minWidth: 260 }}
          aria-label="Line for the avatar to speak"
        />
        <button
          onClick={() => avatarRef.current?.speak(line)}
          disabled={!ready}
        >
          Speak line
        </button>
        <button
          className="secondary"
          onClick={() => avatarRef.current?.interrupt()}
          disabled={!ready}
        >
          Interrupt
        </button>
        <button
          className="secondary"
          onClick={() => setView((v) => (v === "center" ? "pip" : "center"))}
        >
          {view === "center" ? "Move to PIP" : "Move to center"}
        </button>
        <button
          onClick={() => avatarRef.current?.stop()}
          disabled={stopped || !ready}
          style={{ background: "var(--danger)" }}
        >
          {stopped ? "Stopped" : "■ Stop avatar"}
        </button>
      </div>

      <p style={styles.dim}>
        Status: {ready ? "ready" : "connecting"} · {isSpeaking ? "speaking" : "idle"} ·
        view: {view}
      </p>

      <VoiceAvatar
        ref={avatarRef}
        view={view}
        language="en"
        onReady={() => setReady(true)}
        onSpeakingChange={setIsSpeaking}
        onError={setError}
        onClosed={() => {
          setStopped(true);
          setIsSpeaking(false);
        }}
      />
    </main>
  );
}

const styles: Record<string, React.CSSProperties> = {
  main: { maxWidth: 720, margin: "0 auto", padding: "2rem 1.5rem" },
  controls: {
    display: "flex",
    gap: "0.5rem",
    flexWrap: "wrap",
    margin: "1rem 0",
  },
  dim: { color: "var(--text-dim)", fontSize: "0.9rem" },
  error: { color: "#ff8a8a" },
};
