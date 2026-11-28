"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import Avatar, { AvatarGender, AvatarHandle, AvatarView } from "./Avatar";
import { AUDIO_ONLY as AUDIO_ONLY_ENV } from "./constants";
import { VoiceLiveClient } from "../lib/voiceLive";

// A friendly, gender-appropriate name is assigned per session so the avatar can
// introduce itself ("I'm Riya") and be labelled by name in the conversation.
const AVATAR_NAMES: Record<AvatarGender, string[]> = {
  female: ["Riya", "Anaya", "Meera"],
  male: ["Arjun", "Aarav", "Kabir"],
};

function pickAvatarName(gender: AvatarGender): string {
  const pool = AVATAR_NAMES[gender];
  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * Plays a stream of base64 PCM (24kHz/16-bit/mono) chunks directly in the
 * browser via Web Audio — used in AUDIO_ONLY mode instead of feeding HeyGen.
 * Chunks are scheduled back-to-back so playback is gapless; `onSpeaking`
 * reports when audio is playing (debounced), mirroring HeyGen's speak events.
 */
class PcmPlayer {
  private ctx: AudioContext | null = null;
  private nextTime = 0;
  private sources: AudioBufferSourceNode[] = [];
  private endTimer: number | null = null;
  private speaking = false;
  // Second destination, in parallel with the speakers, exposing this audio as a
  // MediaStream so the session recording can capture the avatar's voice. In
  // AUDIO_ONLY there is no HeyGen stream to tap, so without this the recording
  // would carry only the microphone.
  private tap: MediaStreamAudioDestinationNode | null = null;

  constructor(
    private onSpeaking: (b: boolean) => void,
    private rate = 24000,
  ) {}

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.ctx = new Ctor({ sampleRate: this.rate });
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    if (!this.tap) this.tap = this.ctx.createMediaStreamDestination();
    return this.ctx;
  }

  /** The spoken audio as a MediaStream, for mixing into the recording. */
  getStream(): MediaStream | null {
    this.ensureCtx();
    return this.tap?.stream ?? null;
  }

  enqueue(b64: string): void {
    if (!b64) return;
    const ctx = this.ensureCtx();
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const i16 = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    if (!i16.length) return;
    const buf = ctx.createBuffer(1, i16.length, this.rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    if (this.tap) src.connect(this.tap); // same audio, into the recording mix
    // Re-anchor after an idle gap (e.g. while the customer was answering the
    // previous question): schedule slightly AHEAD of "now" so a buffer is never
    // queued at/behind a clock that was frozen while the context auto-suspended
    // — which silently drops it and makes a later question play no audio.
    const now = ctx.currentTime;
    if (this.nextTime < now + 0.03) this.nextTime = now + 0.06;
    src.start(this.nextTime);
    this.nextTime += buf.duration;
    this.sources.push(src);
    src.onended = () => {
      const idx = this.sources.indexOf(src);
      if (idx >= 0) this.sources.splice(idx, 1);
    };
    if (!this.speaking) {
      this.speaking = true;
      this.onSpeaking(true);
    }
    this.scheduleEnd();
  }

  private scheduleEnd(): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    const ctx = this.ctx;
    if (!ctx) return;
    const ms = Math.max(0, (this.nextTime - ctx.currentTime) * 1000) + 250;
    this.endTimer = window.setTimeout(() => {
      this.endTimer = null;
      if (this.speaking) {
        this.speaking = false;
        this.onSpeaking(false);
      }
    }, ms);
  }

  /** Barge-in: stop everything queued/playing. */
  clear(): void {
    this.sources.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* ignore */
      }
    });
    this.sources = [];
    this.nextTime = this.ctx ? this.ctx.currentTime : 0;
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    if (this.speaking) {
      this.speaking = false;
      this.onSpeaking(false);
    }
  }

  dispose(): void {
    this.clear();
    try {
      void this.ctx?.close();
    } catch {
      /* ignore */
    }
    this.ctx = null;
  }
}

/** Imperative handle used by the KYC state machine. Mirrors the old avatar API
 *  (so call sites are unchanged) plus beginQa() for the policy discussion. */
export interface VoiceAvatarHandle {
  /** Speak `text` verbatim (scripted line). */
  speak: (text: string) => void;
  /** No-op — kept for API parity with the old avatar's prefetch(). */
  prefetch: (text: string) => void;
  /** PIVC step 2: hand the identity questions to Voice Live. */
  beginVerification: () => void;
  /** Hand the policy discussion to Voice Live's own turn-taking. */
  beginQa: () => void;
  /** Barge-in: stop the avatar mid-sentence. */
  interrupt: () => void;
  /** End both the HeyGen and Voice Live sessions. */
  stop: () => void;
  /** The HeyGen avatar's live MediaStream (for the session recording). Null in
   *  AUDIO_ONLY, where there is no visual avatar at all. */
  getStream: () => MediaStream | null;
  /** The avatar's VOICE as a MediaStream, in either mode — HeyGen's stream
   *  normally, the local TTS player in AUDIO_ONLY. Kept separate from
   *  getStream() so the recording still captures speech when there's no video. */
  getAudioStream: () => MediaStream | null;
}

interface VoiceAvatarProps {
  view: AvatarView;
  language?: "hi" | "en";
  /** When false, the HeyGen avatar still connects (prewarm), but the Voice Live
   *  session is NOT started yet — so we can warm the slow avatar during the
   *  entry screen and only connect Voice Live (with the chosen name/policy) once
   *  the flow actually starts. Defaults to true. */
  active?: boolean;
  /** Selected sample policy PDF id (grounds the Q&A), if any. */
  docId?: string | null;
  /** Customer name so the backend loads their record server-side. */
  customerName?: string | null;
  onSpeakingChange?: (isSpeaking: boolean) => void;
  onReady?: () => void;
  onError?: (message: string) => void;
  onClosed?: () => void;
  onUserTranscript?: (text: string) => void;
  onAvatarTranscript?: (text: string) => void;
  onQaDone?: () => void;
  /** No curated policy questions exist — nothing can be verified this session. */
  onQaUnavailable?: () => void;
  /** PIVC identity step cleared (two questions correct). */
  onVerificationDone?: () => void;
  /** Fired once with the avatar's assigned display name (e.g. "Riya"). */
  onName?: (name: string) => void;
  /** Fired once with the randomly-chosen avatar's gender. */
  onGender?: (gender: AvatarGender) => void;
  /** Skip the HeyGen visual avatar for THIS session: no token, no paid session,
   *  and the TTS is played locally with a placeholder in place of the video.
   *  Chosen per session at the start screen; falls back to the build-time
   *  NEXT_PUBLIC_AUDIO_ONLY flag when not supplied. Never changes mid-session. */
  audioOnly?: boolean;
}

/**
 * HeyGen avatar driven by Azure Voice Live.
 *
 * The HeyGen `Avatar` provides the on-screen video + lip-sync; a Voice Live
 * session provides the brain + voice (STT + LLM + TTS). Voice Live's TTS audio
 * (PCM) is fed into HeyGen's repeatAudio() for lip-sync. The Azure voice is
 * matched to the randomly-chosen avatar's gender, and both are multilingual.
 *
 * In AUDIO_ONLY mode the HeyGen avatar is skipped entirely: the TTS PCM is
 * played directly via a PcmPlayer and a lightweight placeholder is shown.
 */
const VoiceAvatar = forwardRef<VoiceAvatarHandle, VoiceAvatarProps>(
  function VoiceAvatar(
    {
      view,
      language = "hi",
      active = true,
      docId,
      customerName,
      onSpeakingChange,
      onReady,
      onError,
      onClosed,
      onUserTranscript,
      onAvatarTranscript,
      onQaDone,
      onQaUnavailable,
      onVerificationDone,
      onName,
      onGender,
      audioOnly,
    },
    ref,
  ) {
    // Per-session mode, defaulting to the build-time flag. Mirrored into a ref
    // because the imperative handle and the long-lived Voice Live callbacks are
    // built once; the value is fixed for the session's lifetime, so a ref is
    // safe and avoids stale closures.
    const AUDIO_ONLY = audioOnly ?? AUDIO_ONLY_ENV;
    const audioOnlyRef = useRef(AUDIO_ONLY);
    audioOnlyRef.current = AUDIO_ONLY;

    const heygenRef = useRef<AvatarHandle>(null);
    const voiceRef = useRef<VoiceLiveClient | null>(null);
    const playerRef = useRef<PcmPlayer | null>(null);
    const startedRef = useRef(false);
    const heygenReadyRef = useRef(false);
    // True once the HeyGen avatar has failed or closed. Voice Live keeps sending
    // TTS audio regardless, and that audio must never be routed to an avatar
    // that cannot play it - see the local-player fallback in onAudio.
    const heygenDeadRef = useRef(false);
    const voiceReadyRef = useRef(false);
    const readyFiredRef = useRef(false);
    const genderRef = useRef<AvatarGender | null>(null);
    const avatarNameRef = useRef<string>("");
    const activeRef = useRef(active);
    activeRef.current = active;

    // For the AUDIO_ONLY placeholder.
    const [displayName, setDisplayName] = useState("");
    const [speaking, setSpeaking] = useState(false);

    const cbRef = useRef({
      onReady,
      onError,
      onClosed,
      onSpeakingChange,
      onUserTranscript,
      onAvatarTranscript,
      onQaDone,
      onQaUnavailable,
      onVerificationDone,
      onName,
      onGender,
    });
    cbRef.current = {
      onReady,
      onError,
      onClosed,
      onSpeakingChange,
      onUserTranscript,
      onAvatarTranscript,
      onQaDone,
      onQaUnavailable,
      onVerificationDone,
      onName,
      onGender,
    };

    const maybeFireReady = useCallback(() => {
      if (readyFiredRef.current) return;
      if (heygenReadyRef.current && voiceReadyRef.current) {
        readyFiredRef.current = true;
        cbRef.current.onReady?.();
      }
    }, []);

    // Connect Voice Live (STT+LLM+TTS) using the resolved gender + the CURRENT
    // grounding props. Routes TTS audio to HeyGen, or to the PcmPlayer when
    // AUDIO_ONLY. Starts exactly once.
    const startVoiceLive = useCallback(() => {
      if (startedRef.current) return;
      const gender = genderRef.current;
      if (!gender) return;
      startedRef.current = true;
      const avatarName = avatarNameRef.current || pickAvatarName(gender);
      // Built on demand so it is also available as a fallback when the visual
      // avatar dies mid-call, not just when AUDIO_ONLY was chosen up front.
      const ensureLocalPlayer = () => {
        if (!playerRef.current) {
          playerRef.current = new PcmPlayer((b) => {
            setSpeaking(b);
            cbRef.current.onSpeakingChange?.(b);
          });
        }
        return playerRef.current;
      };
      if (audioOnlyRef.current) ensureLocalPlayer();
      const client = new VoiceLiveClient({
        onReady: () => {
          voiceReadyRef.current = true;
          maybeFireReady();
        },
        onAudio: (pcm) => {
          // Play locally when there is no usable avatar. Previously this went
          // to heygenRef unconditionally outside AUDIO_ONLY, and the local
          // player was only ever created for AUDIO_ONLY - so if the avatar
          // failed to start (or dropped mid-call), every chunk was silently
          // discarded and the customer heard nothing at all while the UI still
          // showed "listening".
          if (audioOnlyRef.current || heygenDeadRef.current) {
            ensureLocalPlayer().enqueue(pcm);
          } else {
            void heygenRef.current?.playAudio(pcm);
          }
        },
        onUserTranscript: (t) => cbRef.current.onUserTranscript?.(t),
        onAvatarTranscript: (t) => cbRef.current.onAvatarTranscript?.(t),
        onQaDone: () => cbRef.current.onQaDone?.(),
        onQaUnavailable: () => cbRef.current.onQaUnavailable?.(),
        onVerificationDone: () => cbRef.current.onVerificationDone?.(),
        // Server-side barge-in (Azure VAD caught the user speaking before the
        // browser did). Drain local playback so HeyGen stops talking off the
        // already-buffered PCM tail.
        onInterrupted: () => {
          if (audioOnlyRef.current) playerRef.current?.clear();
          else heygenRef.current?.interrupt();
        },
        onError: (m) => cbRef.current.onError?.(m),
        // In AUDIO_ONLY there's no HeyGen Avatar to report the close, so surface
        // it here (drives the "Stop verification" button state).
        onClosed: () => {
          if (audioOnlyRef.current) cbRef.current.onClosed?.();
        },
      });
      voiceRef.current = client;
      client
        .start({ language, gender, avatarName, docId, customerName })
        .catch((err: unknown) =>
          cbRef.current.onError?.(
            err instanceof Error ? err.message : "Microphone/voice unavailable.",
          ),
        );
    }, [language, docId, customerName, maybeFireReady]);

    // Resolve gender + name, then (if active) start Voice Live.
    // - HeyGen mode: gender comes from the token via handleGender.
    // - AUDIO_ONLY: no token, so pick a gender client-side once active.
    const resolveGender = useCallback(
      (gender: AvatarGender) => {
        if (genderRef.current) return; // once
        genderRef.current = gender;
        cbRef.current.onGender?.(gender);
        const avatarName = pickAvatarName(gender);
        avatarNameRef.current = avatarName;
        setDisplayName(avatarName);
        cbRef.current.onName?.(avatarName);
        if (activeRef.current) startVoiceLive();
      },
      [startVoiceLive],
    );

    // AUDIO_ONLY: there is no HeyGen to wait for. Pick a gender ourselves once
    // the flow is active and start Voice Live directly. Skipped if the HeyGen
    // prewarm (below) already resolved a gender - e.g. the user switched to
    // "without avatar" after the avatar-token prewarm had already reported one.
    useEffect(() => {
      if (!audioOnlyRef.current || !active || genderRef.current) return;
      heygenReadyRef.current = true; // nothing visual to wait on
      resolveGender(Math.random() < 0.5 ? "male" : "female");
    }, [active, resolveGender]);

    // Connect Voice Live once the flow becomes active and a gender is known -
    // whether that gender came from the HeyGen prewarm (token fetched while
    // still on the name-entry screen, before `active`) or from the AUDIO_ONLY
    // effect above. Previously this bailed out whenever audioOnlyRef.current
    // was true, which meant: prewarm resolves gender while active is still
    // false (so resolveGender's own startVoiceLive() call is a no-op) -> user
    // picks "without avatar" (audioOnly flips true) -> this effect now skips
    // itself for being audio-only, AND the effect above skips itself because
    // genderRef.current is already set. Voice Live never started at all.
    useEffect(() => {
      if (active && genderRef.current && !startedRef.current) startVoiceLive();
    }, [active, startVoiceLive]);

    useImperativeHandle(
      ref,
      () => ({
        speak: (text: string) => voiceRef.current?.speak(text),
        prefetch: () => {},
        beginVerification: () => voiceRef.current?.beginVerification(),
        beginQa: () => voiceRef.current?.beginQa(),
        interrupt: () => {
          voiceRef.current?.interrupt();
          if (audioOnlyRef.current) playerRef.current?.clear();
          else heygenRef.current?.interrupt();
        },
        stop: () => {
          voiceRef.current?.stop();
          if (audioOnlyRef.current) playerRef.current?.dispose();
          else heygenRef.current?.stop();
        },
        getStream: () =>
          audioOnlyRef.current ? null : (heygenRef.current?.getStream() ?? null),
        getAudioStream: () =>
          // Same condition as onAudio: whichever player is actually producing
          // sound is the one the recording has to tap, or a session that fell
          // back to local playback would be recorded silent.
          audioOnlyRef.current || heygenDeadRef.current
            ? (playerRef.current?.getStream() ?? null)
            : (heygenRef.current?.getStream() ?? null),
      }),
      [],
    );

    // Stop the Voice Live session + audio on unmount (HeyGen cleans itself up).
    useEffect(() => {
      return () => {
        voiceRef.current?.stop();
        playerRef.current?.dispose();
      };
    }, []);

    // --- AUDIO_ONLY: lightweight placeholder (no video) ---
    if (AUDIO_ONLY) {
      const isPip = view === "pip";
      return (
        <div style={{ ...audioStyles.base, ...(isPip ? audioStyles.pip : audioStyles.center) }}>
          <div style={{ ...audioStyles.orb, ...(speaking ? audioStyles.orbActive : null) }}>
            🔊
          </div>
          <div style={audioStyles.name}>{displayName || "Assistant"}</div>
          <div style={audioStyles.hint}>{speaking ? "Speaking…" : "Listening"}</div>
        </div>
      );
    }

    return (
      <Avatar
        ref={heygenRef}
        view={view}
        onGender={resolveGender}
        onReady={() => {
          heygenReadyRef.current = true;
          maybeFireReady();
        }}
        onSpeakingChange={onSpeakingChange}
        onError={(m) => {
          // Route audio locally from here on; the visual avatar is gone but the
          // conversation can continue perfectly well as voice-only.
          heygenDeadRef.current = true;
          heygenReadyRef.current = true; // stop gating "ready" on a dead avatar
          maybeFireReady();
          onError?.(m);
        }}
        onClosed={() => {
          heygenDeadRef.current = true;
          onClosed?.();
        }}
      />
    );
  },
);

export default VoiceAvatar;

const audioStyles: Record<string, React.CSSProperties> = {
  base: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    background: "linear-gradient(160deg, #10222e, #0a161e)",
    borderRadius: 12,
    color: "#e7eef2",
  },
  center: { width: "100%", height: "100%", aspectRatio: "1 / 1" },
  pip: {
    position: "absolute",
    right: 14,
    bottom: 14,
    width: "min(38%, 240px)",
    aspectRatio: "1 / 1",
    boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
    border: "2px solid rgba(255,255,255,0.7)",
    zIndex: 5,
  },
  orb: {
    width: 72,
    height: 72,
    borderRadius: "50%",
    display: "grid",
    placeItems: "center",
    fontSize: 30,
    background: "rgba(94,224,138,0.14)",
    transition: "transform 0.2s ease, box-shadow 0.2s ease",
  },
  orbActive: {
    transform: "scale(1.08)",
    boxShadow: "0 0 0 8px rgba(94,224,138,0.14), 0 0 24px rgba(94,224,138,0.5)",
  },
  name: { fontWeight: 700, fontSize: "1rem" },
  hint: { fontSize: "0.78rem", opacity: 0.7 },
};
