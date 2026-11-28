"use client";

import { useState } from "react";

interface StartScreenProps {
  /** Called with the trimmed name when the user starts the session. */
  onStart: (name: string) => void;
}

/**
 * Phase 1 entry screen: a single name input and a Start button that stays
 * disabled until a non-empty name is entered.
 */
export default function StartScreen({ onStart }: StartScreenProps) {
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const canStart = trimmed.length > 0;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (canStart) onStart(trimmed);
  };

  return (
    <div style={styles.card}>
      <h1 style={styles.title}>SnapKYC</h1>
      <p style={styles.subtitle}>
        Guided identity verification. Let&apos;s start with your name.
      </p>
      <form onSubmit={handleSubmit} style={styles.form}>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Enter your full name"
          aria-label="Your name"
          autoFocus
          style={styles.input}
        />
        <button type="submit" disabled={!canStart}>
          Start
        </button>
      </form>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  card: {
    maxWidth: 420,
    margin: "0 auto",
    textAlign: "center",
  },
  title: {
    fontSize: "2.4rem",
    margin: "0 0 0.25rem",
  },
  subtitle: {
    color: "var(--text-dim)",
    margin: "0 0 1.5rem",
  },
  form: {
    display: "flex",
    gap: "0.5rem",
    justifyContent: "center",
  },
  input: {
    flex: 1,
  },
};
