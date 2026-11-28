"use client";

import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  AgentEventsEnum,
  LiveAvatarSession,
  SessionEvent,
  SessionState,
} from "@heygen/liveavatar-web-sdk";
import { API_BASE_URL, AVATAR_PIP_WIDTH } from "./constants";

/** Where the avatar is rendered: large centered, or a small PIP in the corner. */
export type AvatarView = "center" | "pip";

export type AvatarGender = "male" | "female";

/** Imperative handle for the HeyGen visual/lip-sync engine.
 *
 * The avatar has no voice of its own (LITE mode): the caller supplies audio and
 * HeyGen lip-syncs it. Here that audio is produced by Azure Voice Live and
 * played via playAudio(); this component only handles the video + lip-sync. */
export interface AvatarHandle {
  /** Lip-sync a complete PCM (24kHz/16-bit/mono) utterance, base64-encoded.
   *  Waits until the session is connected + attached, then plays it. */
  playAudio: (pcmBase64: string) => Promise<void>;
  /** Stop the avatar mid-sentence. */
  interrupt: () => void;
  /** End the session entirely to stop consuming HeyGen credits (irreversible). */
  stop: () => void;
  /** The avatar's live MediaStream (video + audio), or null before it's ready.
   *  Used to composite the avatar into the session recording. */
  getStream: () => MediaStream | null;
}

interface AvatarProps {
  view: AvatarView;
  /** Fired whenever the avatar starts/stops talking (drives UI sequencing). */
  onSpeakingChange?: (isSpeaking: boolean) => void;
  /** Fired once the avatar stream is attached and visible. */
  onReady?: () => void;
  /** Fired with the randomly-chosen avatar's gender (from the token), so the
   *  caller can match the Azure voice (male avatar -> male voice). */
  onGender?: (gender: AvatarGender) => void;
  /** Fired on a fatal setup/connection error, with a human-readable message. */
  onError?: (message: string) => void;
  /** Fired when the session is explicitly ended via stop(). */
  onClosed?: () => void;
}

type ConnState = "connecting" | "ready" | "error" | "closed";

/**
 * HeyGen LiveAvatar (LITE mode) presenter — visuals + lip-sync only.
 *
 * - Fetches a short-lived session token from our backend (API key stays
 *   server-side); the token also carries the chosen avatar's gender.
 * - Starts a LITE session (`voiceChat:false`: no HeyGen mic/LLM).
 * - Attaches the avatar's video+audio to a <video> element on stream-ready.
 * - playAudio() feeds Azure Voice Live's PCM into the SDK's repeatAudio().
 * - Closes the session on unmount so we stop consuming credits.
 */
const Avatar = forwardRef<AvatarHandle, AvatarProps>(function Avatar(
  { view, onSpeakingChange, onReady, onGender, onError, onClosed },
  ref,
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<LiveAvatarSession | null>(null);
  // Set once the session is explicitly ended, so playAudio() stops playing.
  const stoppedRef = useRef(false);
  // True once the session reaches CONNECTED — repeatAudio() only works then.
  const connectedRef = useRef(false);
  // True once the stream is attached to our <video>, so audio is audible.
  const attachedRef = useRef(false);
  // Ordered queue of base64 PCM chunks awaiting playback, plus a single-drainer
  // guard, so streamed chunks play in order and only after we're connected.
  const playQueueRef = useRef<string[]>([]);
  const drainingRef = useRef(false);
  // Streamed audio arrives as many small chunks, so HeyGen fires speak
  // started/ended per chunk. Debounce the "ended" so the flicker coalesces into
  // one continuous "speaking" span per utterance (else callers that wait for
  // the avatar to finish would fire between chunks).
  const speakEndTimerRef = useRef<number | null>(null);

  const [connState, setConnState] = useState<ConnState>("connecting");
  // Why the avatar failed (out of credits, all sessions busy, …) so the tile
  // can say something actionable instead of a bare "unavailable".
  const [errorMsg, setErrorMsg] = useState("");
  const [isSpeaking, setIsSpeaking] = useState(false);

  useImperativeHandle(
    ref,
    () => {
      // Play queued chunks in order. Waits (once) until the session is
      // connected + attached, so early chunks buffer instead of being dropped;
      // then streams every chunk via repeatAudio the moment it's available.
      const drain = async () => {
        if (drainingRef.current) return;
        drainingRef.current = true;
        for (let i = 0; i < 150; i++) {
          if (stoppedRef.current) {
            playQueueRef.current = [];
            drainingRef.current = false;
            return;
          }
          const session = sessionRef.current;
          const isConnected =
            connectedRef.current || session?.state === SessionState.CONNECTED;
          if (session && isConnected && attachedRef.current) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const session = sessionRef.current;
        while (session && !stoppedRef.current && playQueueRef.current.length) {
          // The session can drop mid-conversation (e.g. HeyGen's max session
          // duration). Never call repeatAudio on a disconnected session — it
          // throws "Session needs to be connected"; bail cleanly instead.
          const live =
            connectedRef.current || session.state === SessionState.CONNECTED;
          if (!live) {
            playQueueRef.current = [];
            break;
          }
          try {
            session.repeatAudio(playQueueRef.current.shift() as string);
          } catch {
            playQueueRef.current = [];
            break;
          }
        }
        drainingRef.current = false;
        // A chunk may have arrived just as we cleared the flag — drain again.
        if (playQueueRef.current.length) void drain();
      };

      return {
        // Queue a base64 PCM chunk and ensure the drainer is running.
        playAudio: async (pcmBase64: string) => {
          if (stoppedRef.current || !pcmBase64) return;
          playQueueRef.current.push(pcmBase64);
          void drain();
        },
        interrupt: () => {
          playQueueRef.current = []; // drop anything queued (barge-in)
          sessionRef.current?.interrupt();
        },
        getStream: () =>
          (videoRef.current?.srcObject as MediaStream | null) ?? null,
        stop: () => {
          if (stoppedRef.current) return;
          stoppedRef.current = true;
          playQueueRef.current = [];
          if (speakEndTimerRef.current) clearTimeout(speakEndTimerRef.current);
          void sessionRef.current?.stop();
          sessionRef.current = null;
          setIsSpeaking(false);
          setConnState("closed");
          onClosed?.();
        },
      };
    },
    [onClosed],
  );

  useEffect(() => {
    // `disposed` guards against React StrictMode's double-mount (dev) and any
    // unmount while we're still awaiting start() — so we never leave an
    // orphaned paid session running.
    let disposed = false;
    let session: LiveAvatarSession | null = null;

    async function init() {
      try {
        const res = await fetch(`${API_BASE_URL}/api/kyc/avatar-token`, {
          method: "POST",
        });
        if (!res.ok) {
          // The backend classifies the upstream failure (out of credits, all
          // sessions busy, bad credentials, unreachable) into a line worth
          // showing the customer. Surface it instead of a bare status code.
          let reason = `avatar-token returned ${res.status}`;
          try {
            const body = await res.json();
            if (typeof body?.detail === "string" && body.detail) {
              reason = body.detail;
            }
          } catch {
            /* non-JSON error body — keep the status-code fallback */
          }
          throw new Error(reason);
        }
        const { session_token, voice } = await res.json();
        if (!session_token) throw new Error("No session token returned.");
        if (disposed) return;
        // The token carries the avatar's gender (as its "voice" hint). Report
        // it so the caller can pick a matching Azure voice.
        const gender: AvatarGender = voice === "male" ? "male" : "female";
        onGender?.(gender);

        // LITE: no voice chat (no mic input, no HeyGen LLM).
        session = new LiveAvatarSession(session_token, { voiceChat: false });
        sessionRef.current = session;

        session.on(SessionEvent.SESSION_STREAM_READY, () => {
          if (disposed || !videoRef.current) return;
          session?.attach(videoRef.current); // binds both video + audio tracks
          attachedRef.current = true;
          setConnState("ready");
          onReady?.();
        });

        // repeatAudio() only works once CONNECTED, so flip the flag and fire
        // onReady here too (idempotent) — audio can start the moment we connect.
        session.on(SessionEvent.SESSION_STATE_CHANGED, (st: SessionState) => {
          if (disposed) return;
          if (st === SessionState.CONNECTED) {
            connectedRef.current = true;
            onReady?.();
          } else if (connectedRef.current) {
            // Was connected, now not — the session ended mid-conversation
            // (e.g. HeyGen's max session duration). Stop feeding it and surface
            // a clean close instead of throwing on the next repeatAudio.
            connectedRef.current = false;
            playQueueRef.current = [];
            if (speakEndTimerRef.current) clearTimeout(speakEndTimerRef.current);
            setIsSpeaking(false);
            setConnState("closed");
            onClosed?.();
          }
        });

        session.on(AgentEventsEnum.AVATAR_SPEAK_STARTED, () => {
          if (speakEndTimerRef.current) {
            clearTimeout(speakEndTimerRef.current);
            speakEndTimerRef.current = null;
          }
          setIsSpeaking(true);
          onSpeakingChange?.(true);
        });
        session.on(AgentEventsEnum.AVATAR_SPEAK_ENDED, () => {
          // Wait for a short silence before declaring the turn over — a new
          // chunk starting within the window keeps it "speaking".
          if (speakEndTimerRef.current) clearTimeout(speakEndTimerRef.current);
          speakEndTimerRef.current = window.setTimeout(() => {
            speakEndTimerRef.current = null;
            setIsSpeaking(false);
            onSpeakingChange?.(false);
          }, 700);
        });

        await session.start();
        if (disposed) void session.stop();
      } catch (err) {
        if (disposed) return;
        const msg =
          err instanceof Error ? err.message : "Avatar failed to start.";
        setConnState("error");
        setErrorMsg(msg);
        onError?.(msg);
      }
    }

    void init();

    return () => {
      disposed = true;
      if (speakEndTimerRef.current) clearTimeout(speakEndTimerRef.current);
      void sessionRef.current?.stop();
      sessionRef.current = null;
    };
    // Run once on mount; callbacks are read via the latest closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isPip = view === "pip";
  const containerStyle: React.CSSProperties = isPip
    ? { ...styles.base, ...styles.pip, width: `min(38%, ${AVATAR_PIP_WIDTH}px)` }
    : { ...styles.base, ...styles.center };

  return (
    <div style={containerStyle}>
      <video ref={videoRef} autoPlay playsInline style={styles.video} />

      {connState !== "ready" && (
        <div style={styles.overlay}>
          {connState === "connecting" && "Connecting to assistant…"}
          {connState === "closed" && "Assistant stopped"}
          {connState === "error" && (errorMsg || "Assistant unavailable")}
        </div>
      )}

      {connState === "ready" && isSpeaking && (
        <div style={styles.speakingDot} title="Speaking" />
      )}
    </div>
  );
});

export default Avatar;

const styles: Record<string, React.CSSProperties> = {
  base: {
    position: "relative",
    background: "#000",
    borderRadius: 12,
    overflow: "hidden",
  },
  center: { width: "100%", height: "100%", aspectRatio: "1 / 1" },
  pip: {
    position: "absolute",
    right: 14,
    bottom: 14,
    aspectRatio: "1 / 1",
    boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
    border: "2px solid rgba(255,255,255,0.7)",
    zIndex: 5,
  },
  video: { width: "100%", height: "100%", objectFit: "cover", display: "block" },
  overlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    padding: "1rem",
    color: "#f4f0e6",
    background: "rgba(0,0,0,0.55)",
    fontSize: "0.9rem",
  },
  speakingDot: {
    position: "absolute",
    top: 10,
    left: 10,
    width: 12,
    height: 12,
    borderRadius: "50%",
    background: "#5ee08a",
    boxShadow: "0 0 8px #5ee08a",
  },
};
