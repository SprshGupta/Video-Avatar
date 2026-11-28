// Browser client for the Azure Voice Live relay (`/api/kyc/voice-live`), in
// HeyGen-avatar mode.
//
// Voice Live is the avatar's brain + voice; the HeyGen avatar does the visuals
// and lip-sync. So this client does NOT play audio itself — it hands each
// finished spoken utterance (base64 PCM 24 kHz) to `onUtterance`, and the caller
// feeds it into HeyGen's repeatAudio(). It owns:
//   1. the control WebSocket to our backend relay (never talks to Azure directly),
//   2. mic capture -> 24 kHz PCM16 -> binary WS frames (via an AudioWorklet).
//
// The KYC state machine drives it with speak() (verbatim scripted lines) and
// beginQa() (hand the policy discussion to Voice Live's turn-taking).

import { API_BASE_URL } from "../components/constants";

export interface VoiceLiveCallbacks {
  /** Session configured; safe to speak(). */
  onReady?: () => void;
  /** A chunk of the avatar's speech as base64 PCM (24kHz/16-bit/mono),
   *  streamed as it arrives so playback can start immediately. */
  onAudio?: (pcmBase64: string) => void;
  /** Finalized transcript of what the customer said (for grading). */
  onUserTranscript?: (text: string) => void;
  /** Finalized transcript of what the avatar said. */
  onAvatarTranscript?: (text: string) => void;
  /** The model ended the policy discussion (finish_discussion tool). */
  onQaDone?: () => void;
  /** The backend has NO curated policy questions, so this session cannot
   *  verify anything. The flow still ends gracefully, but the result must not
   *  be presented (or filed) as a successful verification. */
  onQaUnavailable?: () => void;
  /** PIVC step 2 cleared: two identity questions answered correctly, so the
   *  call can move on to the product declarations. */
  onVerificationDone?: () => void;
  /** The backend cancelled the current response (server-side VAD barge-in or
   *  an explicit interrupt). Callers should stop local playback immediately —
   *  otherwise the avatar keeps talking off already-buffered PCM. */
  onInterrupted?: () => void;
  /** Fatal error; the session is unusable. */
  onError?: (message: string) => void;
  /** The session closed. */
  onClosed?: () => void;
}

export interface VoiceLiveStartParams {
  language: "hi" | "en";
  /** Avatar gender, so the Azure voice matches (male avatar -> male voice). */
  gender: "male" | "female";
  /** The avatar's display name (persona), e.g. "Riya". */
  avatarName?: string | null;
  docId?: string | null;
  customerName?: string | null;
}

const TARGET_RATE = 24000;

export class VoiceLiveClient {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private micNode: AudioWorkletNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micStream: MediaStream | null = null;
  private cb: VoiceLiveCallbacks;
  private closed = false;
  private micStreaming = false;

  constructor(cb: VoiceLiveCallbacks) {
    this.cb = cb;
  }

  /** Open the relay WS, request the mic, and configure the session. */
  async start(params: VoiceLiveStartParams): Promise<void> {
    // Acquire the mic up front so a permission denial fails fast.
    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    const wsBase = API_BASE_URL.replace(/^http/, "ws");
    const ws = new WebSocket(`${wsBase}/api/kyc/voice-live`);
    this.ws = ws;
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "start",
          language: params.language,
          gender: params.gender,
          avatar_name: params.avatarName ?? null,
          doc_id: params.docId ?? null,
          customer_name: params.customerName ?? null,
        }),
      );
    };
    ws.onmessage = (ev) => this.onRelayMessage(ev);
    ws.onerror = () => this.cb.onError?.("Voice connection error.");
    ws.onclose = () => {
      if (!this.closed) this.cb.onClosed?.();
    };
  }

  /** Say `text` verbatim (scripted line — no LLM improvisation). */
  speak(text: string): void {
    this.send({ type: "speak", text });
  }

  /** PIVC step 2: swap to the identity questions (server-VAD turn-taking). */
  beginVerification(): void {
    void this.startMic();
    this.send({ type: "begin_verification" });
  }

  /** Hand the policy discussion to Voice Live (server-VAD turn-taking). */
  beginQa(): void {
    void this.startMic();
    this.send({ type: "begin_qa" });
  }

  /** Barge-in: cancel the current avatar response. */
  interrupt(): void {
    this.send({ type: "interrupt" });
  }

  /** Tear everything down. */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.send({ type: "stop" });
    this.stopMic();
    try {
      void this.audioCtx?.close();
    } catch {
      /* ignore */
    }
    this.micStream?.getTracks().forEach((t) => t.stop());
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.cb.onClosed?.();
  }

  // --- relay message handling ------------------------------------------------

  private onRelayMessage(ev: MessageEvent): void {
    if (typeof ev.data !== "string") return; // relay sends JSON text only
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    switch (msg.type) {
      case "ready":
        // Start streaming the mic as soon as the session exists, not at
        // beginQa. Until this, Azure could not HEAR the customer during the
        // greeting, so interrupting it did nothing at all: server-side VAD
        // never fired, the scripted line played to the end, and the flow moved
        // on to the policy questions as if nothing had been said.
        void this.startMic();
        this.cb.onReady?.();
        break;
      case "audio":
        // Stream each chunk straight to the caller (-> HeyGen repeatAudio),
        // so lip-sync starts on the first chunk instead of after the whole
        // utterance is generated.
        if (typeof msg.audio === "string") this.cb.onAudio?.(msg.audio);
        break;
      case "audio_done":
        break; // streaming: nothing to flush
      case "user_transcript":
        if (msg.text) this.cb.onUserTranscript?.(msg.text as string);
        break;
      case "avatar_transcript":
        if (msg.text) this.cb.onAvatarTranscript?.(msg.text as string);
        break;
      case "qa_done":
        this.cb.onQaDone?.();
        break;
      case "qa_unavailable":
        this.cb.onQaUnavailable?.();
        break;
      case "verification_done":
        this.cb.onVerificationDone?.();
        break;
      case "interrupted":
        this.cb.onInterrupted?.();
        break;
      case "error":
        this.cb.onError?.((msg.message as string) || "Voice session error.");
        break;
    }
  }

  // --- mic capture -----------------------------------------------------------

  private async startMic(): Promise<void> {
    if (this.micStreaming || !this.micStream) return;
    this.micStreaming = true;
    const ctx = new AudioContext({ sampleRate: TARGET_RATE });
    this.audioCtx = ctx;
    // A freshly created AudioContext often starts "suspended"; without resuming
    // it the worklet never runs and Azure hears silence (avatar can't listen).
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* ignore — best effort */
      }
    }
    await ctx.audioWorklet.addModule("/voice-live-worklet.js");
    const source = ctx.createMediaStreamSource(this.micStream);
    this.micSource = source;
    const node = new AudioWorkletNode(ctx, "pcm-downsampler", {
      processorOptions: { targetRate: TARGET_RATE },
    });
    this.micNode = node;
    node.port.onmessage = (e) => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(e.data as ArrayBuffer); // binary PCM16 frame
      }
    };
    source.connect(node);
    // Do NOT connect to destination — we don't want to hear our own mic.
  }

  private stopMic(): void {
    this.micStreaming = false;
    try {
      this.micNode?.port.close();
      this.micNode?.disconnect();
      this.micSource?.disconnect();
    } catch {
      /* ignore */
    }
    this.micNode = null;
    this.micSource = null;
  }

  private send(obj: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }
}
