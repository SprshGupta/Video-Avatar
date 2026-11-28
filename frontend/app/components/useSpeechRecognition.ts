"use client";

// -----------------------------------------------------------------------------
// Thin wrapper over the browser Web Speech API (SpeechRecognition). Used to
// (a) hear the user's "yes" at the greeting, and (b) capture the spoken answer
// to the liveness question. Degrades gracefully: if the browser has no speech
// recognition, `supported` is false and callers fall back to a button.
// -----------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from "react";
import { RECOGNITION_LANG } from "./constants";

// Devanagari terms are matched by substring (JS \b word boundaries are ASCII-
// only and don't sit between Devanagari letters), so these regexes have no \b.
const HI_AFFIRM = /(हाँ|हां|हा|जी|ठीक|चलो|शुरू|तैयार|ओके|हूँ|हूं|बिलकुल|सही)/;
const HI_NEGATIVE = /(नहीं|नही|ना|मत|बंद|रुको|रुकिए|रद्द)/;
const HI_NO_DOC = /(नहीं है|नही है|पास नहीं|मेरे पास नहीं|छोड़|स्किप)/;

/** True if the text sounds like an affirmative ("yes", "haan", "हाँ", …). */
export function isAffirmative(text: string): boolean {
  return (
    /\b(yes|yeah|yep|yup|sure|ok|okay|ready|start|begin|go|haan|ha|han|theek|chalo)\b/i.test(
      text,
    ) || HI_AFFIRM.test(text)
  );
}

/** True if the text sounds like a negative ("no", "nahi", "नहीं", …). */
export function isNegative(text: string): boolean {
  return (
    /\b(no|nope|nah|not now|cancel|stop|nahi|nahin|mat|don'?t)\b/i.test(text) ||
    HI_NEGATIVE.test(text)
  );
}

/** True if the user indicates they don't have / can't show the document. */
export function isNoDocument(text: string): boolean {
  return (
    /(don'?t have|do not have|dont have|haven'?t got|not have|no pan|no aadha?ar|without|skip|nahi hai|nahi h|paas nahi)/i.test(
      text,
    ) || HI_NO_DOC.test(text)
  );
}

interface SpeechRecognitionResult {
  supported: boolean;
  listening: boolean;
  /** Full live text: finalized speech + the current interim guess. For DISPLAY.
   *  Updates on every noise blip, so do NOT drive "answer finished" logic off it. */
  transcript: string;
  /** Finalized speech only. Background noise produces interim (not final)
   *  results, so this stays stable in a noisy room — key answer-accept /
   *  command detection off THIS to avoid false triggers and never-settling. */
  finalTranscript: string;
  start: () => void;
  stop: () => void;
  reset: () => void;
}

export function useSpeechRecognition(
  options: { continuous?: boolean; lang?: string } = {},
): SpeechRecognitionResult {
  // continuous: keep listening across pauses (good for "wait for the answer").
  // lang: BCP-47 recognition locale; defaults to the build-time RECOGNITION_LANG
  // but the caller passes the session's chosen language so it switches at runtime.
  const { continuous = false, lang = RECOGNITION_LANG } = options;
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [finalTranscript, setFinalTranscript] = useState("");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recRef = useRef<any>(null);
  // Pending deferred-restart timer id (see onend).
  const restartTimerRef = useRef<number | null>(null);
  // Finalized text committed from PREVIOUS recognition sessions. Chrome stops
  // the recognizer periodically (even in continuous mode); we restart it and
  // keep appending here so a long answer spanning several sessions is captured
  // in full instead of being truncated to the first fragment.
  const committedRef = useRef("");
  // Finalized text within the CURRENT session (committed to committedRef when
  // the session ends), kept separate so onresult can rebuild without dupes.
  const sessionFinalRef = useRef("");
  // True between start() and stop(): we want to keep listening, so onend
  // (Chrome's auto-stop) should transparently restart rather than give up.
  const wantListeningRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!Ctor) {
      setSupported(false);
      return;
    }
    setSupported(true);
    const rec = new Ctor();
    rec.continuous = continuous;
    // Stream interim results too — this is what lets long, pause-free answers
    // show up live (and keeps the caller's "answer finished" debounce alive
    // while the user is still talking, so it isn't cut off mid-sentence).
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = lang;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onresult = (e: any) => {
      // Rebuild this session's text from all results each event (avoids
      // double-counting), then prefix anything committed from prior sessions.
      let finalThisSession = "";
      let interim = "";
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) finalThisSession += res[0].transcript + " ";
        else interim += res[0].transcript;
      }
      sessionFinalRef.current = finalThisSession;
      const finalAll = (committedRef.current + finalThisSession)
        .replace(/\s+/g, " ")
        .trim();
      const combined = (finalAll + (interim ? " " + interim : ""))
        .replace(/\s+/g, " ")
        .trim();
      setFinalTranscript(finalAll);
      setTranscript(combined);
    };
    rec.onend = () => {
      // Commit whatever was finalized this session, then restart if we still
      // want to listen — so continued speech after Chrome's auto-stop is kept.
      committedRef.current = (committedRef.current + sessionFinalRef.current)
        .replace(/\s+/g, " ");
      sessionFinalRef.current = "";
      setFinalTranscript(committedRef.current.trim());
      // Only the continuous recognizer auto-restarts. The non-continuous one is
      // meant to end when the user stops so the caller can read the answer.
      // Restart is DEFERRED (not called inside onend) — calling start() straight
      // away throws InvalidStateError on Chrome and silently kills the mic,
      // which is exactly what made recognition stop working after a question.
      if (wantListeningRef.current && continuous) {
        if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = window.setTimeout(() => {
          restartTimerRef.current = null;
          if (!wantListeningRef.current) return;
          try {
            rec.start();
          } catch {
            // If it's already running this is harmless; otherwise try once more.
            if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
            restartTimerRef.current = window.setTimeout(() => {
              restartTimerRef.current = null;
              if (!wantListeningRef.current) return;
              try {
                rec.start();
              } catch {
                /* give up quietly */
              }
            }, 300);
          }
        }, 200);
        return; // still listening; don't flip the flag off
      }
      setListening(false);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onerror = (ev: any) => {
      const err = ev?.error;
      // Permission/hardware errors are fatal — stop trying. Transient ones
      // ('no-speech', 'aborted', 'network') let onend handle the restart.
      if (err === "not-allowed" || err === "service-not-allowed") {
        wantListeningRef.current = false;
        setListening(false);
      }
    };
    recRef.current = rec;
    return () => {
      wantListeningRef.current = false;
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      try {
        rec.abort();
      } catch {
        /* ignore */
      }
      recRef.current = null;
    };
  }, [continuous, lang]);

  const start = useCallback(() => {
    const rec = recRef.current;
    if (!rec) return;
    committedRef.current = "";
    sessionFinalRef.current = "";
    setTranscript("");
    setFinalTranscript("");
    wantListeningRef.current = true;
    try {
      rec.start();
      setListening(true);
    } catch {
      /* already started — ignore */
      setListening(true);
    }
  }, []);

  const stop = useCallback(() => {
    const rec = recRef.current;
    wantListeningRef.current = false; // set BEFORE stop so onend won't restart
    if (restartTimerRef.current) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (!rec) return;
    try {
      rec.stop();
    } catch {
      /* ignore */
    }
    setListening(false);
  }, []);

  const reset = useCallback(() => {
    committedRef.current = "";
    sessionFinalRef.current = "";
    setTranscript("");
    setFinalTranscript("");
  }, []);

  return { supported, listening, transcript, finalTranscript, start, stop, reset };
}
