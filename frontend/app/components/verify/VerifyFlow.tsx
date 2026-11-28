"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import VoiceAvatar, { VoiceAvatarHandle } from "../VoiceAvatar";
import {
  AnalysisResult,
  API_BASE_URL,
  CAPTURE_JPEG_QUALITY,
  computeCropRect,
  GUIDE_RECT,
  LOCAL_MODE,
  VIDEO_CONSTRAINTS,
} from "../constants";
import { getScripts, type Scripts, type FlowState } from "../scripts";
import { fetchPivcScript, verifyPivcOtp, type PivcLines } from "../../lib/pivc";
import {
  useSpeechRecognition,
  isNegative,
  isNoDocument,
} from "../useSpeechRecognition";
import {
  chat,
  lookupCustomer,
  listPolicyDocs,
  policyDocDownloadUrl,
  policyDocViewUrl,
  getPolicyQuestions,
  gradePolicyAnswers,
  saveReportData,
  warmPolicyDoc,
  type ChatTurn,
  type PolicyDocItem,
} from "../../lib/chat";
import { authHeader } from "../../lib/auth";
import { useIsMobile } from "../../lib/useIsMobile";
import { CapturedDoc } from "./DocumentPanel";
import Report, { FaceMatchMap } from "./Report";
import ConversationPane, { type Entry } from "./ConversationPane";
import { useFaceMonitor } from "./useFaceMonitor";

type CaptureState = Extract<FlowState, "pan_capture" | "aadhaar_capture">;
type CameraStatus = "off" | "requesting" | "live" | "denied" | "error";
type Pending = "idle" | "analyzing" | "retry";

const DOC_META: Record<CaptureState, { key: "pan" | "aadhaar"; label: string }> = {
  pan_capture: { key: "pan", label: "PAN card" },
  aadhaar_capture: { key: "aadhaar", label: "Aadhaar card" },
};

// Auto-capture: sample the frame on this cadence while the user holds up a doc.
const AUTO_CAPTURE_INTERVAL_MS = 3000;
// After this many unsuccessful auto-attempts on a document, stop asking and
// MOVE FORWARD without it. The avatar asks at most twice (initial + one
// reprompt) within this window.
const MAX_AUTO_ATTEMPTS = 4;

// Treat the avatar as "done speaking" only after this much continuous silence,
// so a pause BETWEEN sentences isn't mistaken for the end of the line (HeyGen
// fires speak-ended per sentence, with a gap that can approach a second).
const SPEECH_SETTLE_MS = 1600;
// Give up waiting for a spoken answer during the policy discussion.
const POLICY_ANSWER_TIMEOUT_MS = 25000;
// Accept a spoken answer after this much silence FOLLOWING finalized speech, so
// the whole answer is captured. Measured off finalized results (which only
// appear once the user pauses), so it's stable against background noise and
// still tolerant of a short mid-answer pause between phrases.
const POLICY_ANSWER_DEBOUNCE_MS = 1800;
// Hard safety ceiling on policy-discussion turns (curated questions + the
// open-floor Q&A afterwards). The LLM's own "done" ends it well before this.
const MAX_POLICY_QUESTIONS = 24;

// Marks the switch from the curated verification questions (avatar asks → we
// grade) to the OPEN FLOOR where the customer asks their own questions (we don't
// grade). Matched against the avatar's spoken line, EN + Hindi.
/** Remove a leading echo of `said` from a TTS transcript.
 *
 *  Compares on a normalised form (case- and punctuation-insensitive) but cuts
 *  the RAW string, so what remains keeps its original wording. Returns "" when
 *  the transcript is nothing but the echo.
 *
 *  Needed because the transcript can arrive as the scripted line concatenated
 *  with whatever the model said next, in one buffer flush. */
function stripSpokenPrefix(raw: string, said: string): string {
  const norm = (s: string) =>
    s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const target = norm(said);
  if (!target) return raw;
  if (norm(raw) === target) return "";
  // Walk forward until the normalised prefix matches, then cut there. The cut
  // can land just before the echo's own closing punctuation (norm() drops it),
  // so trim any leading punctuation off what remains.
  for (let i = 1; i <= raw.length; i++) {
    if (norm(raw.slice(0, i)) === target) {
      return raw
        .slice(i)
        .replace(/^[\s.,;:!?…—-]+/, "")
        .trim();
    }
  }
  return raw;
}

const OPEN_FLOOR_RE =
  /questions about your policy|any (other )?question|anything else|कोई (और )?(सवाल|प्रश्न)|और कुछ|कुछ और/i;
// The policy discussion runs through Azure Voice Live (real-time STT + LLM + TTS
// whose audio drives the HeyGen avatar). Voice Live owns turn-taking, so the
// hand-rolled listen/debounce/watchdog loop below is disabled; we only start it
// (beginQa) and react to its transcripts + finish signal. Flip to false to fall
// back to the old browser-STT + /chat + /tts loop.
const USE_VOICE_LIVE = true;
// Seconds the user has to pose before the selfie photo is auto-captured.
const SELFIE_COUNTDOWN_MS = 3500;
// How long to wait for the spoken selfie prompt to START before taking the photo
// anyway. Generous, because on a slow TTS the first audio can be several seconds
// after say() - but bounded, so a mute avatar cannot stall the flow forever.
const SELFIE_SPEECH_TIMEOUT_MS = 12000;

export default function VerifyFlow({
  initialName,
  resumeId,
}: {
  initialName: string;
  resumeId?: string;
}) {
  const isMobile = useIsMobile();
  // Session language, chosen on the start screen. `lang` (state) drives the
  // recognition locale + Avatar prop + re-render; `langRef`/`scriptsRef` (refs,
  // updated every render) are read inside flow callbacks so the chosen language
  // is never stale, even for callbacks created before the user toggled it.
  // Default the name-entry language to English; the user can switch to Hindi
  // with the toggle (which also re-selects the avatar's spoken language).
  const [lang, setLang] = useState<"hi" | "en">("en");
  const langRef = useRef(lang);
  langRef.current = lang;
  // Avatar gender (from VoiceAvatar once its gender is known) — drives Hindi
  // verb forms in the scripts (male: "करता हूँ" vs female: "करती हूँ").
  const [avatarGender, setAvatarGender] = useState<"male" | "female">("female");
  const scriptsRef = useRef<Scripts>(getScripts(lang, avatarGender));
  scriptsRef.current = getScripts(lang, avatarGender);
  const recLang = lang === "hi" ? "hi-IN" : "en-IN";
  // Name is entered/confirmed on this page; the flow begins on Start.
  const [name, setName] = useState(initialName);
  const [nameDraft, setNameDraft] = useState(initialName);
  // Which start button was pressed (null = idle), so only that one shows a
  // busy label while the customer lookup is in flight.
  const [startBusy, setStartBusy] = useState<"with" | "without" | null>(null);
  // Per-session choice from the start screen: run without the visual avatar.
  //
  // Defaults to TRUE - no avatar - and NOT to NEXT_PUBLIC_AUDIO_ONLY. Starting a
  // HeyGen session costs a credit, and the avatar is prewarmed as soon as this is
  // false, so seeding it from a build-time flag meant a deployment with the flag
  // unset spent a credit on every session before the customer's choice could
  // possibly be read. Only an explicit "Start with avatar" may spend one now.
  // NEXT_PUBLIC_AUDIO_ONLY deliberately does NOT feed into this. It used to seed
  // the initial value, which is what made prod spend a credit per session; it was
  // then briefly used to hide the "Start with avatar" button, which just made the
  // button vanish for anyone whose .env.local set the flag. Both buttons are now
  // always offered and the flag has no say in what the avatar costs.
  const [audioOnly, setAudioOnly] = useState(true);
  // Mirrored into a ref: beginFlow runs after setAudioOnly in the same handler,
  // so reading the state through its closure would give the previous value.
  const audioOnlyRef = useRef(audioOnly);
  audioOnlyRef.current = audioOnly;
  // Sample policy PDFs the user can pick from at the start (backend/app/docs).
  const [policyDocs, setPolicyDocs] = useState<PolicyDocItem[]>([]);
  const [selectedDoc, setSelectedDoc] = useState("");
  const selectedDocRef = useRef("");
  const [state, setState] = useState<FlowState>("name_entry");
  // Mirror of `state` for reading the live value inside event callbacks (the
  // Voice Live transcript handlers) without stale closures.
  const stateRef = useRef<FlowState>("name_entry");
  stateRef.current = state;
  const [caption, setCaption] = useState("");
  const [avatarReady, setAvatarReady] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [avatarError, setAvatarError] = useState("");
  const [avatarStopped, setAvatarStopped] = useState(false);

  const [docs, setDocs] = useState<CapturedDoc[]>([]);
  const [pending, setPending] = useState<Pending>("idle");
  const [retryHint, setRetryHint] = useState("");
  // Live session timeline shown in the right pane (chat + docs + monitoring).
  const [entries, setEntries] = useState<Entry[]>([]);
  const entryIdRef = useRef(0);
  const docEntryKeysRef = useRef<Set<string>>(new Set());
  // The avatar's assigned display name (e.g. "Riya"), from VoiceAvatar once the
  // avatar's gender is known. Shown in the pane + woven into the greeting.
  const [avatarName, setAvatarName] = useState("");
  const avatarNameRef = useRef("");
  // The last line spoken via say() — so a scripted line's Voice Live transcript
  // echo isn't logged to the pane twice.
  const lastSaidRef = useRef("");

  // Report data. Images render immediately from state; they're also uploaded
  // (encrypted, redacted) to the backend for the persistent report.
  const [userPic, setUserPic] = useState<string | null>(null);
  // Face verification: selfie compared to the photo on each ID document.
  const [faceMatch, setFaceMatch] = useState<FaceMatchMap>({});
  const [txnId, setTxnId] = useState<string | null>(null);
  const [completedAt, setCompletedAt] = useState<string>("");
  // Did the server actually record the completion? False means the session is
  // still IN_PROGRESS for reviewers, which the operator needs to see NOW rather
  // than discover later in the admin console. Defaults true so the complete
  // screen doesn't flash a warning while the /complete call is still in flight.
  const [completeSaved, setCompleteSaved] = useState(true);
  // Set when the backend reports it has NO curated policy questions. The flow
  // still ends gracefully, but nothing was actually verified, so the session
  // must not be completed as VERIFIED nor presented as a success.
  const [qaUnavailable, setQaUnavailable] = useState(false);
  // --- PIVC (Pre-Issuance Verification Call) ---------------------------
  // Populated at start when the customer has the declared data on file. When
  // null the session runs the existing policy-brief flow unchanged, so a
  // customer without a PIVC profile is unaffected.
  const pivcRef = useRef<PivcLines | null>(null);
  const [pivcActive, setPivcActive] = useState(false);
  // Step 5. Shown after the product declarations; the code is checked by the
  // backend (a fixed demo code today - see PIVC_DEMO_OTP).
  const [otpValue, setOtpValue] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  // Step 3's photo is taken once per call.
  const pivcPhotoDoneRef = useRef(false);
  // Verification is paused while a second face is in shot. Held in a ref as
  // well as state because the face callback fires outside React's render cycle.
  // True once the spoken selfie prompt has been heard to start. The countdown
  // waits on this so the photo is never taken before the customer has been asked.
  const [selfiePromptSpoken, setSelfiePromptSpoken] = useState(false);
  const [extraFace, setExtraFace] = useState(false);
  const extraFaceRef = useRef(false);
  const qaUnavailableRef = useRef(false);
  const [completeRetrying, setCompleteRetrying] = useState(false);
  const selfieTakenRef = useRef(false);
  // Refs (not state) so the upload in finish() reads the latest captures without
  // stale-closure issues. bbox drives Aadhaar redaction server-side.
  const imagesRef = useRef<{
    pan?: string;
    aadhaar?: { image: string; bbox: number[] | null };
    selfie?: string;
  }>({});
  // Session recording (webcam) — recorded across the camera steps, uploaded on
  // completion. Refs avoid stale closures across the record/stop/upload timing.
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const videoChunksRef = useRef<Blob[]>([]);
  const videoBlobRef = useRef<Blob | null>(null);
  const videoUploadedRef = useRef(false);
  const recordingStartedRef = useRef(false);
  const txnRef = useRef<string | null>(null);
  // Compositor teardown: the canvas draw loop, the audio mixer, and the hidden
  // <video> that plays the avatar stream so it can be drawn / tapped for audio.
  const composeRafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const avatarVideoElRef = useRef<HTMLVideoElement | null>(null);
  // The avatar's voice is wired into the recording mix once, whenever it first
  // becomes available; the timer polls until then.
  const avatarAudioWiredRef = useRef(false);
  const avatarAudioTimerRef = useRef<number | null>(null);

  const [cameraStatus, setCameraStatus] = useState<CameraStatus>("off");
  const [cameraError, setCameraError] = useState("");

  // Voice: hear "yes" at the greeting + the spoken liveness answer. Continuous
  // so it keeps listening across pauses (doesn't shut off mid-thought). Also
  // used during document capture to catch "I don't have my PAN"/"skip".
  const {
    supported: micSupported,
    listening,
    transcript,
    finalTranscript,
    start: startMic,
    stop: stopMic,
    reset: resetMic,
  } = useSpeechRecognition({ continuous: true, lang: recLang });

  // Policy discussion: the avatar asks the doc's curated questions VERBATIM, one
  // at a time (so every question comes from the selected PDF), then opens the
  // floor for the user's own questions (answered by the LLM from the doc facts).
  const [policyQ, setPolicyQ] = useState(""); // current line shown/spoken
  const policyQuestionsRef = useRef<string[]>([]); // curated questions from the PDF
  const policyIndexRef = useRef(0); // which curated question we're on
  const policyPhaseRef = useRef<"questions" | "openfloor" | "done">("questions");
  const policySpokeRef = useRef(false); // a line has started speaking
  const policyArmedRef = useRef(false); // listening for the answer has begun
  const policyDoneRef = useRef(false); // discussion finished (moving on)
  const policyCountRef = useRef(0); // open-floor turns (cap)
  const policyBusyRef = useRef(false); // a /chat turn is in flight
  const policyClosingRef = useRef(false); // speaking the closing line
  const policyClosingSpokeRef = useRef(false);
  const policyAnswerTimerRef = useRef<number | null>(null); // debounce full answer
  // Collected {question, answer} pairs + their graded results for the report.
  const policyQaRef = useRef<{ question: string; answer: string }[]>([]);
  const [policyResults, setPolicyResults] = useState<
    { question: string; answer: string; correct: boolean; expected: string }[]
  >([]);
  // Open-floor phase (the customer asks, the avatar answers). These are NOT
  // graded — they're the customer's own questions, shown as a plain Q&A.
  const qaOpenFloorRef = useRef(false);
  const pendingUserQRef = useRef(""); // a customer question awaiting the reply
  const openQaRef = useRef<{ question: string; answer: string }[]>([]);
  // FIFO queue of curated questions the avatar has ASKED but not yet paired with
  // an answer. Voice Live STT finalizes the user's answer AFTER the avatar has
  // moved to the next question, so answers arrive out of order — pairing each
  // answer with the OLDEST unanswered question keeps the report aligned.
  const askedQueueRef = useRef<string[]>([]);
  const [openQuestions, setOpenQuestions] = useState<
    { question: string; answer: string }[]
  >([]);
  // Mirror of isSpeaking readable inside interval/timeout closures, so nothing
  // auto-advances while the avatar is still talking (keeps UI synced to voice).
  const isSpeakingRef = useRef(false);
  // Debounce timers that fire only after the avatar has been silent a while, so
  // a per-sentence pause isn't treated as the end of the whole line.
  const policySettleRef = useRef<number | null>(null);
  const completeSettleRef = useRef<number | null>(null);
  const selfieTimerRef = useRef<number | null>(null);

  const avatarRef = useRef<VoiceAvatarHandle>(null);
  // The avatar's last spoken line during the policy discussion, so a following
  // user transcript can be paired with the question it answered (for grading).
  const lastAvatarLineRef = useRef<string>("");
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const greetedRef = useRef(false);
  const readyHandledRef = useRef(false);
  // LLM conversation: personal context fed to the avatar's brain + the running
  // dialogue history.
  const userContextRef = useRef<Record<string, unknown>>({});
  const historyRef = useRef<ChatTurn[]>([]);
  // Entered name — sent to /chat so the backend can load the customer's record
  // + policy text server-side (the browser never holds the PII).
  const customerNameRef = useRef<string>("");
  // True when the entered name matches an onboarded customer with a policy doc.
  const hasPolicyRef = useRef(false);
  // Display name of the selected policy (for the greeting).
  const selectedDocNameRef = useRef<string>("");
  // True once the greeting audio has actually begun (so we can detect its end).
  const greetingSpokeRef = useRef(false);
  // True once the completion "thank you" has begun (so we can stop after it).
  const completeSpokeRef = useRef(false);
  // Auto-capture bookkeeping (refs so the interval closure reads fresh values).
  const inFlightRef = useRef(false);
  const attemptsRef = useRef(0);
  const [autoStopped, setAutoStopped] = useState(false);
  // Server-side session id (source of truth + audit). Best-effort: the flow
  // still works if the backend session can't be created.
  const sessionIdRef = useRef<string | null>(null);
  const [rateLimited, setRateLimited] = useState(false);
  // Resume state (when arriving via /verify?resume=<id>).
  const [resuming, setResuming] = useState<boolean>(Boolean(resumeId));
  const [resumeError, setResumeError] = useState("");
  const resumeGreetedRef = useRef(false);
  // Auth gate for the name step: logged-in users skip it (we use their name).
  const [authChecked, setAuthChecked] = useState(false);
  const startedFlowRef = useRef(false);

  // Mirror the timeline + grades so the unload / interrupt closures read fresh
  // values without being re-created on every turn.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const policyResultsRef = useRef(policyResults);
  policyResultsRef.current = policyResults;
  // True once the session has ENDED — either completed or interrupted. Guards
  // against double-saving and against interrupting an already-finished flow.
  const endedRef = useRef(false);
  // The user (or a dropped session) ended verification before completion.
  const [interrupted, setInterrupted] = useState(false);
  // Whether the avatar ever connected — so a mid-flow avatar error is treated as
  // a genuine DROP, not the normal "never connected, continue without it" path.
  const avatarWasReadyRef = useRef(false);

  const started = state !== "name_entry";
  // Document capture (PAN/Aadhaar) runs the AI + panel; the selfie step also
  // uses the camera but takes a plain photo (no AI).
  const isDocCapture = state === "pan_capture" || state === "aadhaar_capture";
  // Camera + recorder stay live through review, the policy discussion, and the
  // selfie — so face/eye movement is monitored throughout (not just capture).
  // The camera stays live for the whole call, not just the capture steps: face
  // monitoring is worthless during the greeting if the camera is off, and that
  // is exactly when a second person is most likely to still be in shot. It also
  // means the session recording covers the greeting and the OTP step, which it
  // previously missed.
  const isCameraStep =
    isDocCapture ||
    state === "welcome" ||
    state === "review" ||
    state === "selfie" ||
    state === "challenge" ||
    state === "otp";
  const currentDoc = isDocCapture ? DOC_META[state as CaptureState] : null;

  // Append a dialogue turn to the running history the LLM sees for context.
  const pushTurn = useCallback((role: "avatar" | "user", text: string) => {
    if (text) historyRef.current = [...historyRef.current, { role, text }];
  }, []);

  // Append an item to the live session timeline (right pane).
  const addEntry = useCallback((e: Omit<Entry, "id">) => {
    setEntries((prev) => [...prev, { id: entryIdRef.current++, ...e }]);
  }, []);

  // Monitoring highlights (face / eye movement) go into the pane as events.
  const onFaceEvent = useCallback(
    (message: string) => addEntry({ kind: "event", text: message }),
    [addEntry],
  );

  // Speak a line, surface it as an on-screen caption, AND log it to the pane.
  const say = useCallback(
    (line: string) => {
      setCaption(line);
      lastSaidRef.current = line;
      addEntry({ kind: "avatar", text: line });
      avatarRef.current?.speak(line);
    },
    [addEntry],
  );

  // Best-effort call to the server-side session API. Never throws — if the
  // backend session layer is down, the guided flow still runs locally.
  const serverCall = useCallback(
    async (path: string, method: "POST" | "PATCH", body?: unknown) => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/kyc/session${path}`, {
          method,
          headers: { "Content-Type": "application/json", ...authHeader() },
          body: body ? JSON.stringify(body) : undefined,
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    },
    [],
  );

  // Begin the flow: set the greeting name, create the server session (source of
  // truth + audit — linked to the user if a token is present), mount the avatar.
  const beginFlow = useCallback(
    (greetName: string, sessionName: string, extraContext?: Record<string, unknown>) => {
      if (startedFlowRef.current) return;
      startedFlowRef.current = true;
      setName(greetName);
      // Context the avatar's LLM uses to personalize the conversation. Extend
      // `extraContext` (account type, product, language, …) to enrich it.
      userContextRef.current = {
        name: sessionName,
        first_name: greetName,
        ...(extraContext || {}),
      };
      setState("welcome");
      void (async () => {
        // Record which mode the customer chose; it changes what the recording
        // contains and cannot be worked out afterwards.
        const s = await serverCall("", "POST", {
          user_name: sessionName,
          avatar_used: !audioOnlyRef.current,
        });
        if (s?.session_id) sessionIdRef.current = s.session_id;
        // The server assigns the transaction id at creation, so asset/video
        // uploads have a valid target from the very start — even if /complete
        // later fails and the session stays IN_PROGRESS.
        if (s?.transaction_id) txnRef.current = s.transaction_id;
      })();
    },
    [serverCall],
  );

  // Entry: take the name, look up the onboarded customer by name (to greet by
  // first name and learn whether they have a policy to discuss), then start.
  // `withoutAvatar` starts an audio-only session: no HeyGen token, no paid
  // avatar session, no ~30-40s startup. The rest of the flow is identical.
  const handleStart = useCallback(async (withoutAvatar: boolean) => {
    const n = nameDraft.trim();
    if (!n) return;
    setAudioOnly(withoutAvatar);
    setStartBusy(withoutAvatar ? "without" : "with");
    customerNameRef.current = n;
    // The selected sample PDF drives the policy discussion; pre-warm its brief.
    selectedDocRef.current = selectedDoc;
    // Policy name for the greeting (drop the trailing filename category tag).
    const picked = policyDocs.find((d) => d.id === selectedDoc);
    selectedDocNameRef.current = picked
      ? picked.name.replace(/\s+(ULIP|HEALTH|PERSONAL|SAVING)$/i, "").trim()
      : "";
    if (selectedDoc) warmPolicyDoc(selectedDoc);
    const { found, firstName, hasPolicy } = await lookupCustomer(n);
    // Does this customer have the declared data a verification call needs? The
    // answer decides which script the whole session runs, so it is resolved
    // BEFORE the avatar says anything.
    const pivc = await fetchPivcScript({ name: n, docId: selectedDoc });
    pivcRef.current = pivc.available ? pivc.lines : null;
    setPivcActive(pivc.available);
    if (!pivc.available && pivc.reasons.length) {
      console.info("[PIVC] not available:", pivc.reasons.join("; "));
    }
    // Discuss a policy if a sample doc is selected OR the customer has one.
    hasPolicyRef.current = Boolean(selectedDoc) || Boolean(found && hasPolicy);
    const first = (found && firstName) || n.split(/\s+/)[0] || n;
    setStartBusy(null);
    beginFlow(first, n);
  }, [nameDraft, selectedDoc, policyDocs, beginFlow]);

  // Reveal the entry screen (unless we're resuming a saved session) and load
  // the selectable sample policy documents.
  useEffect(() => {
    if (resumeId) return; // resume path sets the name from the saved session
    setAuthChecked(true);
    void (async () => {
      const list = await listPolicyDocs();
      setPolicyDocs(list);
      if (list.length) setSelectedDoc((cur) => cur || list[0].id);
    })();
  }, [resumeId]);

  // Proceed from the greeting to the first document (the greeting already asked
  // for it). Runs once; the consent moment is logged here.
  // Assigned once startPolicy is defined (further below), so the greeting step
  // can start the conversation without a forward-reference / TDZ error.
  const startPolicyRef = useRef<(() => void) | null>(null);

  // After the greeting, go STRAIGHT into the policy Q&A. This is a
  // conversation-only flow: PAN/Aadhaar capture and the selfie are not part of
  // it. (Named proceedToPan for historical reasons; it now starts the Q&A.)
  const proceedToPan = useCallback(() => {
    if (readyHandledRef.current) return;
    // Do not advance while paused for a second face. The greeting's fallback
    // timer would otherwise walk past the pause and start the questions with
    // someone else still in shot.
    if (extraFaceRef.current) return;
    readyHandledRef.current = true;
    if (sessionIdRef.current) {
      void serverCall(`/${sessionIdRef.current}/consent`, "PATCH");
    }
    void startPolicyRef.current?.();
  }, [serverCall]);


  // Keep a ref copy of isSpeaking for closures (intervals/timeouts).
  useEffect(() => {
    isSpeakingRef.current = isSpeaking;
  }, [isSpeaking]);

  // Monitor the user's face / eye movement whenever the camera is live.
  // A second face in frame pauses the call. Identity verification has to be
  // completed by the customer alone: someone off-camera could otherwise coach
  // the answers, which is the whole thing these questions exist to prevent.
  const handleExtraFace = useCallback(
    (present: boolean) => {
      if (extraFaceRef.current === present) return; // transitions only
      extraFaceRef.current = present;
      setExtraFace(present);
      if (present) {
        // Cut the avatar off mid-sentence: waiting for it to finish would let
        // a question be asked and answered while a second person is watching.
        avatarRef.current?.interrupt();
        const line = scriptsRef.current.extraFacePause;
        pushTurn("avatar", line);
        addEntry({ kind: "event", text: "Verification paused — another face in frame" });
        say(line);
      } else {
        const line = scriptsRef.current.extraFaceResume;
        pushTurn("avatar", line);
        addEntry({ kind: "event", text: "Frame clear — verification resumed" });
        say(line);
        // If the pause cut the greeting short, say it again from the start.
        // It carries the mandatory diligence statement, so a truncated greeting
        // is not something to just carry on from.
        if (stateRef.current === "welcome") {
          greetedRef.current = false;
          greetingSpokeRef.current = false;
        }
      }
    },
    [say, pushTurn, addEntry],
  );

  useFaceMonitor(
    videoRef,
    isCameraStep && cameraStatus === "live",
    name,
    onFaceEvent,
    handleExtraFace,
  );

  // Clear any in-flight timers + the recognizer transcript whenever the step
  // changes (so a phrase heard in one step can't leak into the next).
  useEffect(() => {
    resetMic();
    if (policySettleRef.current) {
      clearTimeout(policySettleRef.current);
      policySettleRef.current = null;
    }
    if (completeSettleRef.current) {
      clearTimeout(completeSettleRef.current);
      completeSettleRef.current = null;
    }
    if (selfieTimerRef.current) {
      clearTimeout(selfieTimerRef.current);
      selfieTimerRef.current = null;
    }
  }, [state, resetMic]);

  // --- Greeting (step 1): speak the human-like greeting the MOMENT the avatar
  //     connects (or errors). The greeting introduces the avatar by name, then
  //     asks for the PAN + Aadhaar, so we auto-advance to capture once done. ---
  useEffect(() => {
    if (state !== "welcome" || greetedRef.current) return;
    if (!avatarReady && !avatarError) return; // wait only for connect/error
    greetedRef.current = true;
    // Built at speak time so the avatar's name (resolved from its gender) is
    // woven into a single greeting — no duplicate "Hello".
    const policyName = selectedDocNameRef.current;
    const avatarNm = avatarNameRef.current;
    // LOCAL_MODE (local dev): just "Hi {name}" then straight into verification.
    // PIVC: steps 1 and 2's opening lines are compliance copy rendered by the
    // backend, spoken verbatim and in order. Everything after them is driven by
    // the model (identity questions), so we only speak the openers here.
    const pivc = pivcRef.current;
    if (pivc) {
      const opener = [pivc.greeting, pivc.diligence, pivc.verification_intro];
      opener.forEach((l) => pushTurn("avatar", l));
      say(opener.join(" "));
      const fallback = window.setTimeout(proceedToPan, 20000);
      return () => clearTimeout(fallback);
    }
    const line = LOCAL_MODE
      ? scriptsRef.current.greetingLocal(name)
      : policyName
        ? scriptsRef.current.greetingFull(name, policyName, avatarNm)
        : scriptsRef.current.greeting(name, avatarNm);
    pushTurn("avatar", line);
    say(line);
    // Fallback: advance even if speak-ended events never fire (e.g. TTS voice).
    const fallback = window.setTimeout(proceedToPan, 9000);
    return () => clearTimeout(fallback);
  }, [state, avatarReady, avatarError, name, say, pushTurn, proceedToPan, extraFace]);

  // Advance to PAN capture as soon as the greeting finishes speaking.
  useEffect(() => {
    if (state !== "welcome" || !greetedRef.current) return;
    if (isSpeaking) greetingSpokeRef.current = true;
    else if (greetingSpokeRef.current) proceedToPan();
  }, [state, isSpeaking, proceedToPan]);

  // At COMPLETE the questions are already done (in the policy discussion). Just
  // say the thank-you and, once it finishes, terminate the avatar session.
  useEffect(() => {
    if (state !== "complete" || avatarStopped) return;
    if (isSpeaking) {
      completeSpokeRef.current = true;
    } else if (completeSpokeRef.current) {
      avatarRef.current?.stop();
    }
  }, [state, isSpeaking, avatarStopped]);

  // Fallback: end the session shortly even if speak-ended events don't fire.
  useEffect(() => {
    if (state !== "complete" || avatarStopped) return;
    const id = window.setTimeout(() => avatarRef.current?.stop(), 9000);
    return () => clearTimeout(id);
  }, [state, avatarStopped]);

  // Persist the transcript + graded answers so the admin report shows them.
  // Re-runs when the grades arrive (async), keeping the saved copy current.
  useEffect(() => {
    if (state !== "complete" || !sessionIdRef.current) return;
    const transcript = entries
      .filter((e) => e.text)
      .map((e) => ({ kind: e.kind, text: e.text as string }));
    void saveReportData(sessionIdRef.current, {
      transcript,
      policy_results: policyResults,
    });
  }, [state, policyResults, entries]);

  // --- Resume an unfinished KYC: load the session, prefill captured docs,
  //     and jump straight to the next document (skipping name entry). ---
  useEffect(() => {
    if (!resumeId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/kyc/session/${resumeId}`, {
          headers: { ...authHeader() },
        });
        if (!res.ok) throw new Error(`session ${res.status}`);
        const s = await res.json();
        if (cancelled) return;

        sessionIdRef.current = resumeId;
        // Carry the existing transaction id over so a resumed session keeps
        // uploading its assets under the same report.
        if (s.transaction_id) txnRef.current = s.transaction_id;
        if (s.user_name) {
          setName(s.user_name);
          setNameDraft(s.user_name);
        }

        // Prefill already-confirmed documents into the panel.
        const prefilled: CapturedDoc[] = [];
        for (const key of ["pan", "aadhaar"] as const) {
          const d = s.documents?.[key];
          if (d?.confirmed && d?.fields) {
            prefilled.push({
              key,
              label: key === "pan" ? "PAN card" : "Aadhaar card",
              fields: d.fields,
              masked: key === "aadhaar",
            });
          }
        }
        setDocs(prefilled);

        // We've already greeted + consented in the original session.
        readyHandledRef.current = true;
        greetedRef.current = true;

        const panDone = Boolean(s.documents?.pan?.confirmed);
        const aadhaarDone = Boolean(s.documents?.aadhaar?.confirmed);
        if (!panDone) setState("pan_capture");
        else if (!aadhaarDone) setState("aadhaar_capture");
        else setState("review"); // both docs done — review, then photo
        setResuming(false);
      } catch {
        if (!cancelled) {
          setResuming(false);
          setAuthChecked(true); // fall back to the name-entry screen
          setResumeError(
            "We couldn't resume that verification. You can start a new one below.",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeId]);

  // On resume, greet "welcome back" once the avatar connects, then auto-capture.
  useEffect(() => {
    if (!resumeId || resuming || resumeGreetedRef.current) return;
    if (!avatarReady) return;
    if (state === "review") {
      resumeGreetedRef.current = true;
      say(scriptsRef.current.review);
    } else if (state === "pan_capture" || state === "aadhaar_capture") {
      resumeGreetedRef.current = true;
      const label = state === "pan_capture" ? "PAN card" : "Aadhaar card";
      say(scriptsRef.current.resume(name, label));
    }
  }, [resumeId, resuming, avatarReady, state, name, say]);

  // Upload the recording once both the blob and the transaction id are ready.
  const tryUploadVideo = useCallback(() => {
    const blob = videoBlobRef.current;
    const txn = txnRef.current;
    if (!blob || !txn || videoUploadedRef.current || !sessionIdRef.current) return;
    videoUploadedRef.current = true;
    fetch(`${API_BASE_URL}/api/kyc/report/${txn}/video`, {
      method: "POST",
      headers: { "Content-Type": blob.type || "video/webm", ...authHeader() },
      body: blob,
    }).catch(() => {
      videoUploadedRef.current = false; // allow a later retry
    });
  }, []);

  // Tear down the compositor (draw loop + audio mixer + hidden avatar video).
  const teardownCompositor = useCallback(() => {
    if (composeRafRef.current != null) {
      cancelAnimationFrame(composeRafRef.current);
      composeRafRef.current = null;
    }
    if (avatarAudioTimerRef.current != null) {
      clearInterval(avatarAudioTimerRef.current);
      avatarAudioTimerRef.current = null;
    }
    avatarAudioWiredRef.current = false;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (avatarVideoElRef.current) {
      avatarVideoElRef.current.srcObject = null;
      avatarVideoElRef.current = null;
    }
  }, []);

  // Build ONE recording that shows the user's camera full-frame with the avatar
  // as a picture-in-picture corner, and whose audio is the mic + the avatar's
  // TTS voice mixed together. Falls back to the raw camera stream if compositing
  // isn't possible (e.g. no avatar yet, or an unsupported browser).
  const buildRecordStream = useCallback((cameraStream: MediaStream): MediaStream => {
    const camVideo = videoRef.current;
    // Nothing to composite (avatar not connected) — record the camera as-is.
    if (!camVideo || typeof HTMLCanvasElement.prototype.captureStream !== "function") {
      return cameraStream;
    }

    // Prefer the live metadata, but fall back to the track's reported size,
    // since videoWidth can still be 0 the instant recording starts.
    const camSettings = cameraStream.getVideoTracks()[0]?.getSettings?.() ?? {};
    const W = camVideo.videoWidth || camSettings.width || 1280;
    const H = camVideo.videoHeight || camSettings.height || 720;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return cameraStream;

    // Hidden <video> to draw the avatar from (its own on-screen video keeps
    // playing the audio to the user; this one is muted to avoid double sound).
    //
    // Attached LAZILY from inside the draw loop rather than captured once here:
    // recording starts as soon as the camera opens, which can be before the
    // avatar has connected, and a snapshot taken at that moment would leave the
    // avatar out of the ENTIRE recording even though it appears seconds later.
    let avatarVideo: HTMLVideoElement | null = null;
    const attachAvatarVideo = () => {
      if (avatarVideo) return;
      const stream = avatarRef.current?.getStream?.() ?? null;
      if (!stream || !stream.getVideoTracks().length) return;
      avatarVideo = document.createElement("video");
      avatarVideo.srcObject = stream;
      avatarVideo.muted = true;
      avatarVideo.playsInline = true;
      void avatarVideo.play().catch(() => {});
      avatarVideoElRef.current = avatarVideo;
    };

    const draw = () => {
      attachAvatarVideo();
      if (camVideo.readyState >= 2) {
        ctx.drawImage(camVideo, 0, 0, W, H);
      } else {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
      }
      if (avatarVideo && avatarVideo.readyState >= 2 && avatarVideo.videoWidth) {
        const pipW = Math.round(W * 0.28);
        const pipH = Math.round(pipW * (avatarVideo.videoHeight / avatarVideo.videoWidth));
        const pad = Math.round(W * 0.02);
        const x = W - pipW - pad;
        const y = H - pipH - pad;
        ctx.save();
        ctx.fillStyle = "#000";
        ctx.fillRect(x - 3, y - 3, pipW + 6, pipH + 6);
        ctx.drawImage(avatarVideo, x, y, pipW, pipH);
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.strokeRect(x, y, pipW, pipH);
        ctx.restore();
      }
      composeRafRef.current = requestAnimationFrame(draw);
    };
    draw();

    const canvasStream = canvas.captureStream(30);

    // Mix mic + avatar audio into a single track via Web Audio. (Both source
    // streams are also playing through media elements, which is what lets the
    // Web Audio tap actually receive the remote WebRTC audio.)
    let audioTracks = cameraStream.getAudioTracks();
    try {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (Ctor) {
        const audioCtx = new Ctor();
        void audioCtx.resume().catch(() => {});
        const dest = audioCtx.createMediaStreamDestination();
        if (cameraStream.getAudioTracks().length) {
          audioCtx.createMediaStreamSource(cameraStream).connect(dest);
        }
        // The avatar's voice, connected as soon as it exists. Like the video
        // above this cannot be a one-time snapshot: in AUDIO_ONLY the TTS player
        // is built when Voice Live starts, and HeyGen's stream arrives only once
        // its session connects — both can happen after recording has begun.
        // getAudioStream() covers both modes (HeyGen's stream, or the local
        // player's tap when there is no visual avatar).
        const connectAvatarAudio = () => {
          if (avatarAudioWiredRef.current) return;
          const stream = avatarRef.current?.getAudioStream?.() ?? null;
          if (!stream || !stream.getAudioTracks().length) return;
          audioCtx.createMediaStreamSource(stream).connect(dest);
          avatarAudioWiredRef.current = true;
        };
        connectAvatarAudio();
        if (!avatarAudioWiredRef.current) {
          // Poll briefly until the avatar's audio exists, then stop.
          const started = Date.now();
          const timer = window.setInterval(() => {
            connectAvatarAudio();
            if (avatarAudioWiredRef.current || Date.now() - started > 60_000) {
              clearInterval(timer);
              avatarAudioTimerRef.current = null;
            }
          }, 500);
          avatarAudioTimerRef.current = timer;
        }
        audioCtxRef.current = audioCtx;
        if (dest.stream.getAudioTracks().length) {
          audioTracks = dest.stream.getAudioTracks();
        }
      }
    } catch {
      /* keep camera-only audio */
    }

    return new MediaStream([...canvasStream.getVideoTracks(), ...audioTracks]);
  }, []);

  const startRecording = useCallback(
    (stream: MediaStream) => {
      if (recordingStartedRef.current || typeof MediaRecorder === "undefined") return;
      const mimes = [
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
        "video/mp4",
      ];
      const mime = mimes.find((m) => MediaRecorder.isTypeSupported?.(m));
      try {
        const recordStream = buildRecordStream(stream);
        const mr = new MediaRecorder(recordStream, mime ? { mimeType: mime } : undefined);
        videoChunksRef.current = [];
        mr.ondataavailable = (e) => {
          if (e.data && e.data.size) videoChunksRef.current.push(e.data);
        };
        mr.onstop = () => {
          teardownCompositor();
          const blob = new Blob(videoChunksRef.current, {
            type: mr.mimeType || "video/webm",
          });
          videoBlobRef.current = blob;
          setVideoUrl(URL.createObjectURL(blob));
          tryUploadVideo();
        };
        mr.start(1000); // collect a chunk each second so nothing is lost on stop
        mediaRecorderRef.current = mr;
        recordingStartedRef.current = true;
      } catch {
        teardownCompositor();
        /* recording unsupported — flow continues without a video */
      }
    },
    [tryUploadVideo, buildRecordStream, teardownCompositor],
  );

  const stopRecording = useCallback(() => {
    const mr = mediaRecorderRef.current;
    if (mr && mr.state !== "inactive") {
      try {
        mr.stop();
      } catch {
        /* ignore */
      }
    }
  }, []);

  // --- Camera lifecycle: on during any camera step (docs + selfie) ---
  useEffect(() => {
    if (!isCameraStep) return;
    let cancelled = false;
    setCameraStatus("requesting");

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraStatus("error");
        setCameraError("Camera needs HTTPS or localhost in a modern browser.");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia(VIDEO_CONSTRAINTS);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
        setCameraStatus("live");
        startRecording(stream); // record the whole camera span (once)
      } catch (err) {
        if (cancelled) return;
        const dom = err instanceof DOMException ? err.name : "";
        if (dom === "NotAllowedError" || dom === "SecurityError") {
          setCameraStatus("denied");
        } else {
          setCameraStatus("error");
          setCameraError(
            err instanceof Error ? err.message : "Could not access the camera.",
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      // Stop the recorder before the tracks so it flushes cleanly.
      stopRecording();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [isCameraStep, startRecording, stopRecording]);

  const finish = useCallback(() => {
    endedRef.current = true; // completed — no interrupt should fire after this
    setState("complete");
    setPending("idle");
    setCompletedAt(new Date().toISOString());
    // Complete the session and pick up the transaction id for the report.
    void (async () => {
      // Start from the id the server issued at session creation, so the report
      // is reachable even if /complete fails below.
      let txn: string | undefined = txnRef.current || undefined;
      // No backend session at all means nothing is being persisted, so that
      // counts as unsaved too — the operator should be told either way.
      let saved = false;
      if (sessionIdRef.current && qaUnavailableRef.current) {
        // Nothing was verified — record it as INTERRUPTED (ended before
        // completing) rather than VERIFIED. Marking this session complete would
        // file a passing KYC for a customer who was never asked anything.
        const s = await serverCall(`/${sessionIdRef.current}/interrupt`, "POST", {
          reason: "policy_questions_unavailable",
          transcript: entriesRef.current
            .filter((e) => e.text)
            .map((e) => ({ kind: e.kind, text: e.text as string })),
          policy_results: [],
        });
        txn = s?.transaction_id || txn;
        saved = Boolean(s);
      } else if (sessionIdRef.current) {
        // Retried once: a transient failure here used to leave the session at
        // IN_PROGRESS with no transaction id, which hid it from the admin
        // console and sent every asset upload to a 404.
        let s = await serverCall(`/${sessionIdRef.current}/complete`, "POST");
        if (!s) s = await serverCall(`/${sessionIdRef.current}/complete`, "POST");
        txn = s?.transaction_id || txn;
        saved = Boolean(s);
      }
      setCompleteSaved(saved);
      if (!txn) {
        // Client fallback only when there is no backend session at all.
        const rand =
          typeof crypto !== "undefined" && crypto.randomUUID
            ? crypto.randomUUID().replace(/-/g, "")
            : Math.abs(Date.now()).toString(36);
        txn = `SNAP-${rand.slice(0, 10).toUpperCase()}`;
      }
      setTxnId(txn);
      txnRef.current = txn;

      // Persist the captured images (encrypted server-side; Aadhaar redacted).
      // Best-effort and only meaningful when a backend session exists.
      if (sessionIdRef.current) {
        const imgs = imagesRef.current;
        const upload = (kind: string, image: string, bbox?: number[] | null) =>
          fetch(`${API_BASE_URL}/api/kyc/report/${txn}/asset`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...authHeader() },
            body: JSON.stringify({ kind, image_base64: image, number_bbox: bbox ?? null }),
          }).catch(() => {});
        if (imgs.pan) void upload("pan", imgs.pan);
        if (imgs.selfie) void upload("selfie", imgs.selfie);
        if (imgs.aadhaar) void upload("aadhaar", imgs.aadhaar.image, imgs.aadhaar.bbox);
      }
      // Upload the recording if it's already assembled (else onstop handles it).
      tryUploadVideo();
    })();
    // Say the thank-you + "shall I disconnect?" line. We do NOT auto-stop the
    // avatar anymore — it waits for the user to confirm disconnecting.
    // Nothing was verified -> do NOT tell the customer their KYC passed.
    say(
      qaUnavailableRef.current
        ? scriptsRef.current.completeIncomplete(name)
        : scriptsRef.current.complete(name),
    );
  }, [name, say, serverCall, tryUploadVideo]);

  // Re-attempt the completion write after it failed, so the session doesn't sit
  // at IN_PROGRESS for reviewers. Also re-drives the recording upload, which
  // resets its own guard on failure.
  const retryComplete = useCallback(async () => {
    if (!sessionIdRef.current || completeRetrying) return;
    setCompleteRetrying(true);
    const s = await serverCall(`/${sessionIdRef.current}/complete`, "POST");
    setCompleteRetrying(false);
    if (!s) return;
    setCompleteSaved(true);
    if (s.transaction_id) {
      txnRef.current = s.transaction_id;
      setTxnId(s.transaction_id);
    }
    tryUploadVideo();
  }, [completeRetrying, serverCall, tryUploadVideo]);

  // Step 5. The backend checks the code (a fixed demo code today), and only a
  // pass closes the call — a wrong code must not be able to complete a KYC.
  const submitOtp = useCallback(async () => {
    const code = otpValue.trim();
    if (!code || otpBusy) return;
    setOtpBusy(true);
    setOtpError("");
    const ok = await verifyPivcOtp(code);
    setOtpBusy(false);
    if (!ok) {
      setOtpError("That code did not match. Please check and try again.");
      return;
    }
    const pivc = pivcRef.current;
    if (pivc) {
      pushTurn("avatar", pivc.close);
      say(pivc.close);
    }
    finish();
  }, [otpValue, otpBusy, say, pushTurn, finish]);

  const buildTranscript = useCallback(
    () =>
      entriesRef.current
        .filter((e) => e.text)
        .map((e) => ({ kind: e.kind, text: e.text as string })),
    [],
  );

  // End the verification BEFORE completion (explicit "End verification", or a
  // dropped avatar/Voice Live session). Marks the session INTERRUPTED, assigns a
  // transaction id, and uploads whatever was captured so far (transcript, images,
  // and the partial recording) so it's viewable in the admin console.
  const interruptSession = useCallback(
    async (reason: string) => {
      if (endedRef.current || !startedFlowRef.current) return;
      endedRef.current = true;
      setInterrupted(true);
      stopRecording(); // flush the recorder (onstop assembles the blob + uploads)
      let txn = txnRef.current || undefined;
      if (sessionIdRef.current) {
        const s = await serverCall(`/${sessionIdRef.current}/interrupt`, "POST", {
          reason,
          transcript: buildTranscript(),
          policy_results: policyResultsRef.current,
        });
        txn = s?.transaction_id || txn;
      }
      if (txn) {
        txnRef.current = txn;
        setTxnId(txn);
        // Persist whatever images exist so far (best-effort; mirrors finish()).
        if (sessionIdRef.current) {
          const imgs = imagesRef.current;
          const upload = (kind: string, image: string, bbox?: number[] | null) =>
            fetch(`${API_BASE_URL}/api/kyc/report/${txn}/asset`, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...authHeader() },
              body: JSON.stringify({ kind, image_base64: image, number_bbox: bbox ?? null }),
            }).catch(() => {});
          if (imgs.pan) void upload("pan", imgs.pan);
          if (imgs.selfie) void upload("selfie", imgs.selfie);
          if (imgs.aadhaar) void upload("aadhaar", imgs.aadhaar.image, imgs.aadhaar.bbox);
        }
        tryUploadVideo(); // if the blob is already assembled; else onstop retries
      }
      try {
        avatarRef.current?.stop();
      } catch {
        /* ignore */
      }
    },
    [serverCall, stopRecording, tryUploadVideo, buildTranscript],
  );

  // Trigger 1: browser tab close / navigate away. sendBeacon reliably delivers
  // the small status + transcript payload (a large recording can't be uploaded
  // on unload, so it's skipped here). text/plain avoids a CORS preflight the
  // beacon can't perform.
  useEffect(() => {
    const handler = () => {
      if (endedRef.current || !startedFlowRef.current || !sessionIdRef.current) return;
      if (state === "complete") return;
      const payload = JSON.stringify({
        reason: "unload",
        transcript: buildTranscript(),
        policy_results: policyResultsRef.current,
      });
      try {
        navigator.sendBeacon(
          `${API_BASE_URL}/api/kyc/session/${sessionIdRef.current}/interrupt`,
          new Blob([payload], { type: "text/plain" }),
        );
      } catch {
        /* best-effort */
      }
    };
    window.addEventListener("pagehide", handler);
    window.addEventListener("beforeunload", handler);
    return () => {
      window.removeEventListener("pagehide", handler);
      window.removeEventListener("beforeunload", handler);
    };
  }, [state, buildTranscript]);

  // Trigger 2: the avatar / Voice Live session drops mid-verification. Only fires
  // if the avatar had connected (a genuine drop) and we're past the greeting, so
  // the existing "never connected, continue without it" degrade is unaffected.
  useEffect(() => {
    if (avatarReady) avatarWasReadyRef.current = true;
    if (!avatarError || !avatarWasReadyRef.current) return;
    if (endedRef.current || !startedFlowRef.current) return;
    const midFlow = ["pan_capture", "aadhaar_capture", "review", "selfie", "challenge"].includes(
      state,
    );
    if (midFlow) void interruptSession("session_drop");
  }, [avatarError, avatarReady, state, interruptSession]);

  // --- Face verification: compare the selfie to the photo on each ID card.
  //     Runs in the background (2 vision calls) starting at selfie capture, so
  //     the result is ready on the report without adding a wait to the flow. ---
  const runFaceMatch = useCallback((selfie: string) => {
    const imgs = imagesRef.current;
    const targets: { key: "pan" | "aadhaar"; image: string }[] = [];
    if (imgs.pan) targets.push({ key: "pan", image: imgs.pan });
    if (imgs.aadhaar) targets.push({ key: "aadhaar", image: imgs.aadhaar.image });
    targets.forEach(async ({ key, image }) => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/kyc/face-match`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeader() },
          body: JSON.stringify({
            selfie_base64: selfie,
            document_base64: image,
            document_type: key,
          }),
        });
        if (!res.ok) return;
        const data = await res.json();
        setFaceMatch((prev) => ({ ...prev, [key]: data }));
      } catch {
        /* best-effort — the report just omits this card's match */
      }
    });
  }, []);

  // --- Policy discussion (in the "challenge" state) ---
  // Move to the selfie step (the closing line, if any, has finished).
  const endPolicy = useCallback(() => {
    policyDoneRef.current = true;
    policyPhaseRef.current = "done";
    stopMic();
    // Grade the collected answers in the background (ready by report time).
    const qa = policyQaRef.current;
    if (qa.length) {
      void (async () => {
        const res = await gradePolicyAnswers({
          docId: selectedDocRef.current || undefined,
          name: customerNameRef.current || undefined,
          qa,
          language: langRef.current,
        });
        if (res.length) setPolicyResults(res);
      })();
    }
    // Surface the customer's own (open-floor) questions — shown ungraded.
    setOpenQuestions([...openQaRef.current]);

    // The photo comes AFTER the questions: taking it first meant the customer
    // was asked to pose before they knew what the call was about, and the
    // capture competed with the first question for their attention.
    pushTurn("avatar", scriptsRef.current.selfieAfterQuestions(name));
    say(scriptsRef.current.selfieAfterQuestions(name));
    setState("selfie");
  }, [stopMic, say, pushTurn, name]);

  // Once the photo is taken, close out: PIVC continues to steps 4-5 (next
  // steps, then the OTP, which is what actually completes the call); the
  // conversation-only flow wraps up directly.
  const afterSelfie = useCallback(() => {
    const pivc = pivcRef.current;
    if (pivc) {
      pushTurn("avatar", pivc.next_steps);
      pushTurn("avatar", pivc.otp);
      say(`${pivc.next_steps} ${pivc.otp}`);
      setState("otp");
      return;
    }
    finish();
  }, [finish, say, pushTurn]);

  // Speak a smooth closing line, then move on once it has finished (watched by
  // the effect below) — no abrupt cut.
  const closePolicy = useCallback(() => {
    if (policyDoneRef.current) return;
    policyDoneRef.current = true;
    policyArmedRef.current = false;
    stopMic();
    const line = "Thank you — that's everything about your policy. Let's wrap up.";
    pushTurn("avatar", line);
    setPolicyQ(line);
    say(line);
    policyClosingRef.current = true;
    policyClosingSpokeRef.current = false;
  }, [stopMic, pushTurn, say]);

  // Handle the user's answer/question and advance the discussion.
  const advancePolicy = useCallback(
    async (userMessage?: string) => {
      if (policyBusyRef.current || policyDoneRef.current) return;
      const msg = (userMessage || "").trim();
      if (msg) {
        pushTurn("user", msg);
        addEntry({ kind: "user", text: msg });
      }

      // Phase 1: asking the PDF's curated questions VERBATIM, in order.
      if (policyPhaseRef.current === "questions") {
        const qs = policyQuestionsRef.current;
        // Record the answer to the question that was just asked (for grading).
        if (msg && qs[policyIndexRef.current]) {
          policyQaRef.current.push({ question: qs[policyIndexRef.current], answer: msg });
        }
        policyArmedRef.current = false;
        policySpokeRef.current = false;
        policyIndexRef.current += 1;
        const idx = policyIndexRef.current;
        if (idx < qs.length) {
          pushTurn("avatar", qs[idx]);
          setPolicyQ(qs[idx]);
          say(qs[idx]);
        } else {
          policyPhaseRef.current = "openfloor";
          const line = "Do you have any questions about your policy?";
          pushTurn("avatar", line);
          setPolicyQ(line);
          say(line);
        }
        return;
      }

      // Phase 2: open floor — the user's own questions (answered from the doc).
      if (!msg || isNegative(msg)) {
        closePolicy();
        return;
      }
      policyBusyRef.current = true;
      policyArmedRef.current = false;
      policySpokeRef.current = false;
      const reply = await chat({
        currentStep: "policy_qa",
        userContext: userContextRef.current,
        history: historyRef.current,
        userMessage: msg,
        customerName: customerNameRef.current || undefined,
        docId: selectedDocRef.current || undefined,
        language: langRef.current,
      });
      policyBusyRef.current = false;
      policyCountRef.current += 1;
      const ans = reply.speech;
      if (ans) {
        pushTurn("avatar", ans);
        setPolicyQ(ans);
        say(ans);
      }
      if (reply.done || policyCountRef.current > MAX_POLICY_QUESTIONS) closePolicy();
    },
    [pushTurn, addEntry, say, closePolicy],
  );

  const startPolicy = useCallback(async () => {
    policyDoneRef.current = false;
    policyArmedRef.current = false;
    policySpokeRef.current = false;
    policyBusyRef.current = false;
    policyClosingRef.current = false;
    policyCountRef.current = 0;
    policyIndexRef.current = 0;
    policyPhaseRef.current = "questions";
    policyQaRef.current = [];
    qaOpenFloorRef.current = false;
    pendingUserQRef.current = "";
    openQaRef.current = [];
    askedQueueRef.current = [];
    setPolicyResults([]);
    setOpenQuestions([]);
    setState("challenge");
    lastAvatarLineRef.current = "";

    if (USE_VOICE_LIVE) {
      // Hand straight to Voice Live's Q&A (it asks the curated questions loaded
      // server-side at connect, handles turn-taking, and calls finish_discussion
      // when done). We do NOT speak a separate intro line here: issuing begin_qa
      // right after another scripted response makes the relay switch the session
      // mid-response and the first question gets dropped. The greeting already
      // leads into the questions.
      if (pivcRef.current) {
        // PIVC step 2 first. The product declarations are only reached once the
        // model reports two identity questions correct (verification_done).
        avatarRef.current?.beginVerification();
        return;
      }
      avatarRef.current?.beginQa();
      return;
    }

    // Non-Voice-Live fallback: fetch curated questions and ask the first.
    const { questions } = await getPolicyQuestions(
      selectedDocRef.current || undefined,
      customerNameRef.current || undefined,
      langRef.current,
    );
    policyQuestionsRef.current = questions;
    if (!questions.length) {
      endPolicy();
      return;
    }
    pushTurn("avatar", questions[0]);
    setPolicyQ(questions[0]);
    say(questions[0]); // first question, verbatim from the PDF
  }, [say, pushTurn, endPolicy]);

  // Expose startPolicy to the greeting step (declared above proceedToPan).
  startPolicyRef.current = startPolicy;

  // --- Voice Live policy-discussion callbacks (used when USE_VOICE_LIVE) ---
  // What the avatar just said becomes the current caption and the "question"
  // the next user transcript answers (for grading).
  const handleAvatarTranscript = useCallback(
    (text: string) => {
      if (stateRef.current !== "challenge") return;
      const raw = text.trim();
      if (!raw) return;
      // Strip the transcript echo of a line say() already logged. The echo does
      // NOT always arrive alone: the TTS text buffer flushes once per response,
      // so the scripted line can come back glued to the model's next utterance
      // ("…a few quick questions.Hello, what is your policy number?"). Exact
      // equality missed that and logged the greeting a second time, which is
      // what put it in the pane twice.
      const t = stripSpokenPrefix(raw, lastSaidRef.current);
      if (!t) return; // pure echo, nothing new was said
      setPolicyQ(t);
      pushTurn("avatar", t);
      addEntry({ kind: "avatar", text: t });

      if (!qaOpenFloorRef.current) {
        // Still in the curated-question phase.
        if (OPEN_FLOOR_RE.test(t)) {
          // The avatar just opened the floor ("any questions about your
          // policy?") — this line is a PROMPT, not a curated question.
          qaOpenFloorRef.current = true;
        } else {
          // A curated question the customer will answer (we grade it). Queue it
          // FIFO so a late-arriving answer pairs with the RIGHT question.
          askedQueueRef.current.push(t);
        }
      } else if (pendingUserQRef.current) {
        // Open floor: this avatar line ANSWERS the customer's question.
        openQaRef.current.push({
          question: pendingUserQRef.current,
          answer: t,
        });
        pendingUserQRef.current = "";
      }
    },
    [pushTurn, addEntry],
  );

  const handleUserTranscript = useCallback(
    (text: string) => {
      if (stateRef.current !== "challenge") return;
      const msg = text.trim();
      if (!msg) return;
      pushTurn("user", msg);
      addEntry({ kind: "user", text: msg });
      if (!qaOpenFloorRef.current) {
        // Curated phase: pair with the OLDEST question still awaiting an answer.
        if (askedQueueRef.current.length) {
          const question = askedQueueRef.current.shift() as string;
          policyQaRef.current.push({ question, answer: msg });
        } else if (policyQaRef.current.length) {
          // No pending question — this is a correction/continuation of the last
          // answer (e.g. the customer restated a date). Fold it in.
          const last = policyQaRef.current[policyQaRef.current.length - 1];
          last.answer = `${last.answer} ${msg}`.trim();
        }
      } else if (!isNegative(msg)) {
        // Open floor: the customer is ASKING. Hold it until the avatar replies;
        // a plain "no" is a decline, not a question.
        pendingUserQRef.current = msg;
      }
    },
    [pushTurn, addEntry],
  );

  // PIVC step 2 cleared (two identity questions correct). Take the live photo,
  // then hand the model the product declarations.
  const handleVerificationDone = useCallback(() => {
    const pivc = pivcRef.current;
    if (!pivc || pivcPhotoDoneRef.current) return;
    pivcPhotoDoneRef.current = true;
    // Identity cleared, so go straight to the declarations. The photo used to
    // be taken here (PIVC step 3), but it now happens after the questions:
    // posing before knowing what the call is about was confusing, and the
    // capture competed with the first question for the customer's attention.
    avatarRef.current?.beginQa();
  }, []);

  // Voice Live signalled the discussion is over (finish_discussion tool).
  const handleQaDone = useCallback(() => {
    if (policyDoneRef.current) return;
    endPolicy();
  }, [endPolicy]);

  // --- Selfie (photo only): take a full-frame photo (no AI), then finish. ---
  const captureSelfie = useCallback(() => {
    if (selfieTakenRef.current) return;
    // Never capture while a second person is in shot - the photo is the record
    // of who completed the verification, so it must show them alone.
    if (extraFaceRef.current) return;
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;
    selfieTakenRef.current = true;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", CAPTURE_JPEG_QUALITY);
      imagesRef.current.selfie = dataUrl;
      setUserPic(dataUrl);
      runFaceMatch(dataUrl); // verify against PAN + Aadhaar photos (background)
    }
    afterSelfie();
  }, [afterSelfie, runFaceMatch]);

  // --- Retry: recapture a document whose extracted details looked wrong ---
  const retryDocument = useCallback(
    (key: "pan" | "aadhaar") => {
      setDocs((prev) => prev.filter((d) => d.key !== key));
      if (key === "pan") delete imagesRef.current.pan;
      else delete imagesRef.current.aadhaar;
      attemptsRef.current = 0;
      setAutoStopped(false);
      setRateLimited(false);
      setPending("idle");
      setRetryHint("");
      setState(key === "pan" ? "pan_capture" : "aadhaar_capture");
      say(scriptsRef.current.retry(key === "pan" ? "PAN card" : "Aadhaar card"));
    },
    [say],
  );

  // --- Capture + analyze the current document (used by both auto + manual) ---
  const analyzeFrame = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !currentDoc || video.videoWidth === 0) return;
    if (inFlightRef.current) return; // don't overlap requests
    inFlightRef.current = true;
    attemptsRef.current += 1;

    const crop = computeCropRect(video.videoWidth, video.videoHeight);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(crop.width);
    canvas.height = Math.round(crop.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      inFlightRef.current = false;
      return;
    }
    ctx.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", CAPTURE_JPEG_QUALITY);

    setPending("analyzing");
    try {
      const res = await fetch(`${API_BASE_URL}/api/kyc/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_base64: dataUrl,
          document_type: currentDoc.key,
          session_id: sessionIdRef.current, // enables per-session rate limiting
        }),
      });
      // Rate limit hit: stop auto-scanning and tell the user.
      if (res.status === 429) {
        setAutoStopped(true);
        setPending("retry");
        setRateLimited(true);
        const line =
          "We've reached the scan limit for this session. Please restart to continue.";
        setRetryHint(line);
        say(line);
        return;
      }
      if (!res.ok) throw new Error(`analyze returned ${res.status}`);
      const result: AnalysisResult = await res.json();

      if (result.readable && result.fields) {
        // Replace any prior capture of this doc (supports retry/recapture).
        setDocs((prev) => [
          ...prev.filter((d) => d.key !== currentDoc.key),
          {
            key: currentDoc.key,
            label: currentDoc.label,
            fields: result.fields!,
            masked: currentDoc.key === "aadhaar",
            image: dataUrl, // kept for the report (client-side only)
          },
        ]);
        setPending("idle");
        setRetryHint("");
        // Show the captured details in the live pane (once per document).
        if (!docEntryKeysRef.current.has(currentDoc.key)) {
          docEntryKeysRef.current.add(currentDoc.key);
          addEntry({ kind: "doc", docKey: currentDoc.key });
        }
        // Keep the image for the report + later upload.
        if (currentDoc.key === "pan") {
          imagesRef.current.pan = dataUrl;
        } else {
          imagesRef.current.aadhaar = { image: dataUrl, bbox: result.number_bbox ?? null };
        }
        // Record the capture + confirmation server-side (audit trail).
        if (sessionIdRef.current) {
          const sid = sessionIdRef.current;
          void serverCall(`/${sid}/capture`, "PATCH", {
            document_type: currentDoc.key,
            analysis: result,
          }).then(() =>
            serverCall(`/${sid}/confirm`, "PATCH", {
              document_type: currentDoc.key,
            }),
          );
        }
        // Route by what's captured so far. Once BOTH docs are read: if the
        // customer has a policy on file, start the policy discussion; otherwise
        // thank them and go straight to the selfie photo.
        const hasPan = !!imagesRef.current.pan;
        const hasAadhaar = !!imagesRef.current.aadhaar;
        if (hasPan && hasAadhaar) {
          if (hasPolicyRef.current) {
            startPolicy();
          } else {
            setState("selfie");
          }
        } else if (!hasPan) {
          setState("pan_capture");
          say(scriptsRef.current.requestPan);
        } else {
          setState("aadhaar_capture");
          say(scriptsRef.current.panCaptured);
        }
      } else {
        // Show the guidance every attempt, but only SPEAK it occasionally so the
        // avatar doesn't talk over itself during rapid auto-sampling.
        const line = scriptsRef.current.reprompt(currentDoc.label, result.issues, result.reason);
        setRetryHint(line);
        setPending("retry");
        // Reprompt just once (the 2nd ask) — after the cap we move on.
        if (attemptsRef.current === 2) say(line);
      }
    } catch {
      const line = `I couldn't reach the verification service. Please check your connection and try again.`;
      setRetryHint(line);
      setPending("retry");
      if (attemptsRef.current === 1) say(line);
    } finally {
      inFlightRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentDoc, say, finish]);

  // --- Auto-capture: sample frames on a cadence until a doc reads or we cap out ---
  useEffect(() => {
    // Reset per-document counters whenever the active capture step changes.
    attemptsRef.current = 0;
    setAutoStopped(false);
    if (!isDocCapture || cameraStatus !== "live") return;

    const id = setInterval(() => {
      if (inFlightRef.current) return;
      // Don't scan while the avatar is still speaking its prompt — this keeps
      // the capture in step with the voice (no racing ahead of "show your …").
      if (isSpeakingRef.current) return;
      // Not provided after the cap → move forward WITHOUT this document.
      if (attemptsRef.current >= MAX_AUTO_ATTEMPTS) {
        clearInterval(id);
        if (currentDoc?.key === "pan") {
          say(scriptsRef.current.skipPan);
          setState("aadhaar_capture");
        } else {
          say(scriptsRef.current.skipContinue);
          if (hasPolicyRef.current) startPolicy();
          else setState("selfie");
        }
        return;
      }
      void analyzeFrame();
    }, AUTO_CAPTURE_INTERVAL_MS);

    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDocCapture, cameraStatus, analyzeFrame, currentDoc]);

  // Skip the document steps entirely and go to the policy discussion (e.g. the
  // user has no PAN/Aadhaar to show).
  const skipDocsToPolicy = useCallback(() => {
    stopMic();
    if (hasPolicyRef.current) startPolicy();
    else setState("selfie");
  }, [stopMic, startPolicy]);

  // Listen during document capture so the user can SAY they don't have the
  // documents ("I don't have my PAN", "skip") — then we jump to the policy step.
  useEffect(() => {
    if (!isDocCapture || cameraStatus !== "live") return;
    if (micSupported && !listening) startMic();
  }, [isDocCapture, cameraStatus, micSupported, listening, startMic]);

  useEffect(() => {
    // Key off finalTranscript (finalized speech), NOT the live transcript —
    // background noise produces interim results that could otherwise false-match
    // "skip" and jump past document capture.
    if (!isDocCapture || isSpeakingRef.current) return;
    if (finalTranscript && isNoDocument(finalTranscript)) {
      skipDocsToPolicy();
    }
  }, [isDocCapture, finalTranscript, skipDocsToPolicy]);

  // --- Selfie: the avatar ASKS, and only then is the photo taken. ---
  useEffect(() => {
    if (state !== "selfie" || cameraStatus !== "live" || selfieTakenRef.current) return;
    // Paused because someone else is in shot: hold the countdown rather than
    // snapping a photo with two people in it. Resuming restarts it, because
    // `extraFace` is a dependency.
    if (extraFace) return;

    // The countdown used to start the instant this step began - in parallel with
    // the say() in endPolicy - so with only 3.5s on the clock and several
    // seconds of TTS latency the shutter fired BEFORE the customer had been
    // asked to look at the camera. Wait for the prompt to be spoken first.
    if (isSpeaking) {
      if (!selfiePromptSpoken) setSelfiePromptSpoken(true);
      return; // still talking - do not start counting down yet
    }
    if (!selfiePromptSpoken) {
      // Speech has not started yet. Don't wait forever: if the avatar is mute
      // (audio failed, or it never connected) the photo still has to be taken.
      const watchdog = window.setTimeout(
        () => setSelfiePromptSpoken(true),
        SELFIE_SPEECH_TIMEOUT_MS,
      );
      return () => clearTimeout(watchdog);
    }

    // Prompt delivered: show the short standing instruction (say() has been
    // displaying the spoken line until now, so the caption tracks the audio
    // instead of jumping ahead of it), then give them a moment and snap.
    setCaption(scriptsRef.current.selfiePrompt);
    selfieTimerRef.current = window.setTimeout(captureSelfie, SELFIE_COUNTDOWN_MS);
    return () => {
      if (selfieTimerRef.current) {
        clearTimeout(selfieTimerRef.current);
        selfieTimerRef.current = null;
      }
    };
  }, [state, cameraStatus, captureSelfie, extraFace, isSpeaking, selfiePromptSpoken]);

  // --- Policy discussion ("challenge" state) ---
  // (a) Start listening for the answer only after the question has been SILENT
  //     for SPEECH_SETTLE_MS, so the mic doesn't catch the tail of the question.
  useEffect(() => {
    if (USE_VOICE_LIVE) return; // Voice Live arms/listens itself
    if (state !== "challenge" || policyDoneRef.current) return;
    if (isSpeaking) {
      policySpokeRef.current = true;
      if (policySettleRef.current) {
        clearTimeout(policySettleRef.current);
        policySettleRef.current = null;
      }
      return;
    }
    const questionDone = policySpokeRef.current || avatarStopped || avatarError;
    if (
      questionDone &&
      micSupported &&
      !listening &&
      !policyArmedRef.current &&
      !policyBusyRef.current &&
      !policySettleRef.current
    ) {
      policySettleRef.current = window.setTimeout(() => {
        policySettleRef.current = null;
        policyArmedRef.current = true;
        startMic();
      }, SPEECH_SETTLE_MS);
    }
  }, [state, isSpeaking, micSupported, listening, startMic, avatarStopped, avatarError]);

  // (b) On a spoken answer, wait for the user to FINISH (a short silence) before
  //     accepting, so the whole answer is captured — then advance.
  //     Keyed off finalTranscript (finalized speech only): background noise
  //     produces INTERIM results, so keying off the live transcript meant the
  //     "silence" timer never settled in a noisy room and the question was
  //     skipped by the watchdog. Finalized text is stable against noise.
  useEffect(() => {
    if (USE_VOICE_LIVE) return; // Voice Live's server-VAD accepts answers
    if (state !== "challenge" || policyDoneRef.current) return;
    if (!policyArmedRef.current || finalTranscript.trim().length < 2) return;
    if (policyAnswerTimerRef.current) clearTimeout(policyAnswerTimerRef.current);
    const answer = finalTranscript.trim();
    policyAnswerTimerRef.current = window.setTimeout(() => {
      policyAnswerTimerRef.current = null;
      if (!policyArmedRef.current || policyDoneRef.current) return;
      policyArmedRef.current = false;
      stopMic();
      void advancePolicy(answer);
    }, POLICY_ANSWER_DEBOUNCE_MS);
  }, [state, finalTranscript, stopMic, advancePolicy]);

  // (b2) Safety-arm: the normal path arms the mic off the avatar's speak-ended
  //      event, but HeyGen's speak events for repeatAudio (LITE) can be missed —
  //      in which case the mic would never turn on and the question is skipped.
  //      Force the mic on a few seconds after each question if it's still idle.
  useEffect(() => {
    if (USE_VOICE_LIVE) return; // no HeyGen speak-ended race to guard against
    if (state !== "challenge" || !policyQ || policyDoneRef.current) return;
    const id = window.setTimeout(() => {
      if (
        state === "challenge" &&
        !policyDoneRef.current &&
        !policyBusyRef.current &&
        !policyArmedRef.current &&
        !listening &&
        micSupported &&
        !isSpeakingRef.current
      ) {
        if (policySettleRef.current) {
          clearTimeout(policySettleRef.current);
          policySettleRef.current = null;
        }
        policyArmedRef.current = true;
        startMic();
      }
    }, 5000);
    return () => clearTimeout(id);
  }, [state, policyQ, listening, micSupported, startMic]);

  // (c) Per-question watchdog (resets on each new line): if no answer is heard,
  //     move the discussion along rather than getting stuck.
  useEffect(() => {
    if (USE_VOICE_LIVE) return; // Voice Live handles silence/no-answer itself
    if (state !== "challenge" || !policyQ || policyDoneRef.current) return;
    const id = setTimeout(() => {
      if (!policyDoneRef.current && !policyBusyRef.current) {
        policyArmedRef.current = false;
        stopMic();
        void advancePolicy("");
      }
    }, POLICY_ANSWER_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [state, policyQ, stopMic, advancePolicy]);

  // (d) Smooth ending: after the closing line finishes speaking, move on.
  useEffect(() => {
    if (state !== "challenge" || !policyClosingRef.current) return;
    if (isSpeaking) {
      policyClosingSpokeRef.current = true;
    } else if (policyClosingSpokeRef.current) {
      policyClosingRef.current = false;
      endPolicy();
    }
  }, [state, isSpeaking, endPolicy]);

  const avatarView = isCameraStep ? "pip" : "center";
  // Prewarm the (slow, ~30-40s) HeyGen avatar during the entry screen so it's
  // ready by the time the user presses Start. Voice Live stays deferred until
  // the flow is `started` (via the VoiceAvatar `active` prop), so it connects
  // with the chosen name/policy.
  const avatarMounted =
    started || (state === "name_entry" && authChecked && !resuming);
  const canCaptureManually =
    cameraStatus === "live" && pending !== "analyzing" && !rateLimited;

  // Guide rectangle overlay (matches the crop region).
  const overlayStyle: React.CSSProperties = {
    left: `${(GUIDE_RECT.centerXFraction - GUIDE_RECT.widthFraction / 2) * 100}%`,
    top: `${(GUIDE_RECT.centerYFraction - GUIDE_RECT.heightFraction / 2) * 100}%`,
    width: `${GUIDE_RECT.widthFraction * 100}%`,
    height: `${GUIDE_RECT.heightFraction * 100}%`,
  };

  // Verification ended before completion — a dedicated confirmation screen.
  if (interrupted) {
    return (
      <div style={{ ...styles.root, padding: isMobile ? "1rem 0.85rem" : styles.root.padding }}>
        <header style={styles.topbar}>
          <Link href="/" className="mono" style={styles.back}>
            ← snapkyc
          </Link>
        </header>
        <section style={styles.intro}>
          <p className="eyebrow">video eKYC</p>
          <h1 style={styles.introTitle}>Verification ended</h1>
          <p style={styles.introSub}>
            Your progress has been saved{txnId ? ` (reference ${txnId})` : ""}. Our team
            can review everything captured so far. You can start again anytime.
          </p>
          <Link href="/" style={styles.startBtn}>
            Back to home
          </Link>
        </section>
      </div>
    );
  }

  return (
    <div style={{ ...styles.root, padding: isMobile ? "1rem 0.85rem" : styles.root.padding }}>
      {/* ---------- TOP BAR: name + Start (before), or name + Stop (after) ---------- */}
      <header style={styles.topbar}>
        <Link href="/" className="mono" style={styles.back}>
          ← snapkyc
        </Link>

        {started && (
          <div style={styles.startedRow}>
            <span style={styles.verifying}>
              Verifying <strong>{name}</strong>
            </span>
            {/* Stop the avatar mid-flow to save HeyGen credits while testing.
                Capture still works after stopping; only the avatar voice ends. */}
            <button
              onClick={() => avatarRef.current?.stop()}
              disabled={avatarStopped || !avatarReady}
              style={styles.stopBtn}
              title="End the session to stop consuming avatar credits"
            >
              {avatarStopped ? "Verification stopped" : "■ Stop Verification"}
            </button>
            {/* End the WHOLE verification early: saves the partial recording +
                transcript under a transaction id (status INTERRUPTED) so it's
                viewable in the admin console. */}
            {state !== "complete" && (
              <button
                onClick={() => void interruptSession("user_exit")}
                style={styles.stopBtn}
                title="End verification now and save progress for review"
              >
                ✕ End verification
              </button>
            )}
          </div>
        )}
      </header>

      {/* ---------- RESUMING / PREPARING ---------- */}
      {state === "name_entry" && (resuming || !authChecked) && (
        <section style={styles.intro}>
          <p className="eyebrow">video eKYC</p>
          <h1 style={styles.introTitle}>
            {resuming ? "Resuming your verification…" : "Preparing…"}
          </h1>
          <p style={styles.introSub}>
            {resuming ? "Loading where you left off." : "One moment."}
          </p>
        </section>
      )}

      {/* ---------- ENTRY: name (looked up to personalize + load any policy) ---------- */}
      {state === "name_entry" && !resuming && authChecked && (
        <section style={styles.intro}>
          <p className="eyebrow">video eKYC</p>
          <h1
            style={{
              ...styles.introTitle,
              fontSize: isMobile ? "1.6rem" : styles.introTitle.fontSize,
            }}
          >
            {lang === "hi"
              ? "चलिए आपकी पहचान सत्यापित करते हैं"
              : "Let's verify your identity"}
          </h1>
          <p style={styles.introSub}>
            {lang === "hi"
              ? "अपना नाम दर्ज करें और Start दबाएँ। आपकी असिस्टेंट आपका स्वागत करेगी और आपको मार्गदर्शन देगी।"
              : "Enter your name and press Start. Your assistant will greet you and guide you through it."}
          </p>
          {resumeError && <p style={styles.errorText}>{resumeError}</p>}
          <form
            style={styles.introForm}
            onSubmit={(e) => {
              // Enter / the primary button = start WITHOUT the avatar, matching
              // the first (primary-styled) button in the row below.
              e.preventDefault();
              void handleStart(true);
            }}
          >
            <input
              type="text"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              placeholder={lang === "hi" ? "अपना नाम दर्ज करें" : "Enter your name"}
              aria-label="Your name"
              autoFocus
              style={styles.introInput}
            />

            {/* Language toggle — the avatar speaks + listens in this language. */}
            <div style={styles.langToggle} role="group" aria-label="Language">
              <span style={styles.langToggleLabel}>
                {lang === "hi" ? "भाषा" : "Language"}
              </span>
              <div style={styles.langPills}>
                {(["en", "hi"] as const).map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setLang(code)}
                    aria-pressed={lang === code}
                    style={{
                      ...styles.langPill,
                      ...(lang === code ? styles.langPillActive : null),
                    }}
                  >
                    {code === "en" ? "English" : "हिंदी"}
                  </button>
                ))}
              </div>
            </div>

            {policyDocs.length > 0 && (
              <div style={styles.docPicker}>
                <p style={styles.docPickerLabel}>
                  {lang === "hi"
                    ? "चर्चा के लिए पॉलिसी चुनें:"
                    : "Select the policy to discuss:"}
                </p>
                {policyDocs.map((d) => (
                  <label
                    key={d.id}
                    style={{
                      ...styles.docOption,
                      ...(selectedDoc === d.id ? styles.docOptionActive : null),
                    }}
                  >
                    <input
                      type="radio"
                      name="policyDoc"
                      value={d.id}
                      checked={selectedDoc === d.id}
                      onChange={() => setSelectedDoc(d.id)}
                      style={styles.docRadio}
                    />
                    <span style={styles.docName}>{d.name}</span>
                    <a
                      href={policyDocDownloadUrl(d.id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      style={styles.docDownload}
                      title="Download PDF"
                    >
                      ⬇ Download
                    </a>
                  </label>
                ))}
              </div>
            )}

            {/* Two ways in. Voice-only leads: it skips the HeyGen session
                entirely (no avatar credits, no slow start) and is the reliable
                option when the avatar is unavailable. It is also the form's
                submit button, so pressing Enter does what the primary-styled
                first button says it will. */}
            <div style={styles.startRow}>
              <button
                type="submit"
                disabled={!nameDraft.trim() || startBusy !== null}
                style={styles.startBtn}
              >
                {startBusy === "without"
                  ? lang === "hi"
                    ? "शुरू हो रहा है…"
                    : "Starting…"
                  : lang === "hi"
                    ? "बिना अवतार शुरू करें →"
                    : "Start without avatar →"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!nameDraft.trim() || startBusy !== null}
                style={styles.startBtnAlt}
                onClick={() => void handleStart(false)}
              >
                {startBusy === "with"
                  ? lang === "hi"
                    ? "शुरू हो रहा है…"
                    : "Starting…"
                  : lang === "hi"
                    ? "अवतार के साथ शुरू करें"
                    : "Start with avatar"}
              </button>
            </div>
            <p style={styles.startHint}>
              {lang === "hi"
                ? "बिना अवतार: केवल आवाज़ — तेज़ शुरुआत, वही सत्यापन।"
                : "Without avatar: voice only — starts faster, same verification."}
            </p>
          </form>
        </section>
      )}

      {/* ---------- PROGRESS STEPPER ---------- */}
      {started && (
        <div style={styles.stepper}>
          {["Welcome", "Policy", "Report"].map((label, i) => {
            const phaseIdx =
              state === "welcome" ? 0 : state === "complete" ? 2 : 1;
            const done = i < phaseIdx;
            const active = i === phaseIdx;
            return (
              <div key={label} style={styles.stepItem}>
                <span
                  style={{
                    ...styles.stepDot,
                    ...(done || active ? styles.stepDotOn : null),
                  }}
                >
                  {done ? "✓" : i + 1}
                </span>
                <span
                  style={{
                    ...styles.stepLabel,
                    ...(active ? styles.stepLabelOn : null),
                    ...(isMobile ? { display: "none" } : null),
                  }}
                >
                  {label}
                </span>
                {i < 2 && (
                  <span
                    style={{ ...styles.stepLine, ...(done ? styles.stepLineOn : null) }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ---------- STAGE: one persistent container so the avatar stays mounted
          (moving its DOM would drop the paid HeyGen session). In welcome/complete
          the avatar fills the stage; during capture the CAMERA fills the stage
          (bigger) and the avatar becomes a PIP overlaid inside the video.
          Rendered from the entry screen too (avatarMounted) so the avatar can
          prewarm while the user enters their name. ---------- */}
      {avatarMounted && (
        <div
          style={{
            ...styles.mainGrid,
            ...(isMobile ? { gridTemplateColumns: "1fr" } : null),
            // During name entry the avatar is only PREWARMING — keep it mounted
            // but off-screen so the entry screen looks unchanged.
            ...(state === "name_entry"
              ? {
                  position: "fixed",
                  left: "-99999px",
                  top: 0,
                  width: 360,
                  height: 270,
                  opacity: 0,
                  pointerEvents: "none",
                  zIndex: -1,
                }
              : null),
          }}
        >
          <div style={styles.leftCol}>
            <div style={styles.soloWrap}>
            <div
              style={
                isDocCapture || state === "review" || state === "challenge"
                  ? styles.stageCapture
                  : state === "selfie"
                    ? styles.stageSelfie
                    : state === "complete"
                      ? styles.stageComplete
                      : styles.soloStage
              }
            >
              {isCameraStep && (
                <>
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    style={styles.videoFill}
                  />
                  {/* Document box (PAN/Aadhaar) or oval guide (selfie). */}
                  {cameraStatus === "live" && isDocCapture && (
                    <div style={{ ...styles.guideRect, ...overlayStyle }} />
                  )}
                  {cameraStatus === "live" && state === "selfie" && (
                    <div style={styles.selfieGuide} />
                  )}
                  {cameraStatus !== "live" && (
                    <div style={styles.cameraOverlay}>
                      {cameraStatus === "requesting" && "Starting camera…"}
                      {cameraStatus === "denied" &&
                        "Camera permission denied. Please allow access and reload."}
                      {cameraStatus === "error" && cameraError}
                    </div>
                  )}
                  {cameraStatus === "live" && (
                    <div style={styles.scanBadge}>
                      <span
                        style={{
                          ...styles.scanDot,
                          background:
                            pending === "analyzing"
                              ? "var(--amber)"
                              : "var(--success)",
                        }}
                      />
                      {state === "challenge"
                        ? "In discussion"
                        : state === "review"
                          ? "Review your details"
                          : state === "selfie"
                            ? "Taking your photo…"
                            : pending === "analyzing"
                              ? "Reading…"
                              : autoStopped
                                ? "Auto-scan paused"
                                : "Auto-detecting…"}
                    </div>
                  )}
                </>
              )}

              {/* HeyGen avatar (visuals + lip-sync) driven by Azure Voice Live
                  (STT + LLM + TTS). Fills the stage (welcome) or sits as a PIP
                  inside the video window (capture / selfie). This block only
                  renders after name_entry, so the name + policy are already
                  chosen and Voice Live starts with its server-side grounding. */}
              <VoiceAvatar
                ref={avatarRef}
                view={avatarView}
                active={started}
                audioOnly={audioOnly}
                language={lang as "hi" | "en"}
                docId={selectedDoc || null}
                customerName={name || null}
                onReady={() => setAvatarReady(true)}
                onSpeakingChange={setIsSpeaking}
                onError={(m) => {
                  setAvatarError(m);
                  // Switch the session to voice-only automatically. The avatar
                  // is not coming back (no credits, bad key, unreachable), and
                  // leaving audioOnly=false keeps a dead <Avatar> mounted whose
                  // SDK then retries start/stop against a session that does not
                  // exist. Voice-only is a complete verification, so recover
                  // into it rather than waiting for the customer to press the
                  // "Continue without avatar" button.
                  setAudioOnly(true);
                }}
                onClosed={() => {
                  setAvatarStopped(true);
                  setIsSpeaking(false);
                }}
                onAvatarTranscript={handleAvatarTranscript}
                onUserTranscript={handleUserTranscript}
                onQaDone={handleQaDone}
                onVerificationDone={handleVerificationDone}
                onQaUnavailable={() => {
                  qaUnavailableRef.current = true;
                  setQaUnavailable(true);
                }}
                onName={(n) => {
                  avatarNameRef.current = n;
                  setAvatarName(n);
                }}
                onGender={setAvatarGender}
              />
            </div>
            </div>

          {/* ---------- captions + controls below the stage ---------- */}
          {state === "welcome" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{caption || `Hello, ${name}.`}</p>
              {avatarError && (
                // The backend classifies WHY the avatar failed (out of credits,
                // all sessions busy, unreachable) — show that rather than a bare
                // "unavailable", and make the voice-only route one click away
                // instead of leaving the customer stuck looking at a dead tile.
                <div style={styles.avatarErrorBox} role="alert">
                  <span>{avatarError}</span>
                  {!audioOnly && (
                    <button
                      className="secondary"
                      style={styles.avatarErrorBtn}
                      onClick={() => setAudioOnly(true)}
                    >
                      Continue without avatar
                    </button>
                  )}
                </div>
              )}
              {/* No Continue button: the greeting advances on its own when the
                  speech ends, and a timer covers the case where the speech-ended
                  event never fires (see the greeting effect's fallback). Offering
                  the button as well let customers skip past the greeting - which
                  on a verification call includes the mandatory diligence
                  statement. */}
            </div>
          )}

          {isDocCapture && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{caption}</p>
              <div style={styles.captureControls}>
                {/* No button during normal auto-capture — the frame is grabbed
                    automatically. Only offer a manual capture if auto-scan
                    paused (hit the attempt cap) or the rate limit was reached. */}
                {(autoStopped || rateLimited) && (
                  <button
                    className="secondary"
                    onClick={() => void analyzeFrame()}
                    disabled={!canCaptureManually}
                  >
                    Capture now
                  </button>
                )}
                <span style={styles.stepTag} className="mono">
                  {rateLimited
                    ? "scan limit reached — restart to continue"
                    : autoStopped
                      ? "hold the card steady, then Capture now"
                      : `auto-capturing your ${currentDoc?.label} — hold it in the box`}
                  {" · "}
                  {currentDoc?.key === "pan" ? "step 1 / 2" : "step 2 / 2"}
                </span>
              </div>
              {retryHint && pending === "retry" && (
                <p style={styles.errorText}>{retryHint}</p>
              )}
            </div>
          )}

          {state === "review" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{caption}</p>
              <button style={styles.startBtn} onClick={() => setState("selfie")}>
                Looks good — take my photo →
              </button>
              <span style={styles.stepTag} className="mono">
                or tap Retry on a card above to recapture it
              </span>
            </div>
          )}

          {state === "selfie" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>
                {caption || scriptsRef.current.lookStraight}
              </p>
              <span style={styles.stepTag} className="mono">
                taking your photo…
              </span>
            </div>
          )}

          {/* ---------- POLICY DISCUSSION — voice-only: the avatar asks, the
              customer answers aloud (Azure Voice Live). No text input. ---------- */}
          {state === "challenge" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{policyQ || caption}</p>
              <span style={styles.stepTag} className="mono">
                {isSpeaking ? "🔊 assistant is speaking…" : "🎙 listening — please answer aloud"}
              </span>
              <div style={styles.completeBtns}>
                <button className="ghost" onClick={endPolicy}>
                  End discussion
                </button>
              </div>
            </div>
          )}

          {/* ---------- The policy document being discussed (below the avatar) ---------- */}
          {state === "challenge" && selectedDocRef.current && (
            <div style={styles.docPanel}>
              <div style={styles.docPanelHead}>
                <span style={styles.docPanelTitle}>
                  <span aria-hidden>📄</span> Policy being discussed
                </span>
                <a
                  href={policyDocViewUrl(selectedDocRef.current)}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={styles.docPanelOpen}
                >
                  Open ↗
                </a>
              </div>
              <iframe
                title="Policy document"
                src={policyDocViewUrl(selectedDocRef.current)}
                style={styles.docViewer}
              />
            </div>
          )}

          {/* ---------- PAUSED: a second face is in frame ---------- */}
          {extraFace && (
            <div style={styles.pausedBanner} role="alert">
              ⏸ Verification paused — more than one person is visible. Please ask
              anyone else to step out of view; it will continue automatically.
            </div>
          )}

          {/* ---------- PIVC STEP 5: one-time code ---------- */}
          {state === "otp" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{caption}</p>
              <form
                style={styles.otpForm}
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitOtp();
                }}
              >
                <input
                  value={otpValue}
                  onChange={(e) => {
                    setOtpValue(e.target.value.replace(/\D/g, "").slice(0, 6));
                    setOtpError("");
                  }}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="Enter OTP"
                  aria-label="One-time code"
                  autoFocus
                  style={styles.otpInput}
                  className="mono"
                />
                <button
                  type="submit"
                  disabled={!otpValue.trim() || otpBusy}
                  style={styles.startBtn}
                >
                  {otpBusy ? "Checking…" : "Verify"}
                </button>
              </form>
              {otpError && <p style={styles.errorText}>{otpError}</p>}
              <span style={styles.stepTag} className="mono">
                Sent to your registered mobile via WhatsApp and SMS
              </span>
            </div>
          )}

          {/* ---------- COMPLETE: thank-you + the session ends automatically ---------- */}
          {state === "complete" && (
            <div style={styles.belowStage}>
              <p style={styles.caption}>{caption}</p>
              <span style={styles.stepTag} className="mono">
                {qaUnavailable
                  ? "Session ended — the policy questions were unavailable, so this verification is incomplete and has been sent for review."
                  : avatarStopped
                    ? "Session ended. Your report is below."
                    : "Verification complete. Your report is below."}
              </span>
              {/* The flow finished but the server never confirmed it, so this
                  session still reads as IN_PROGRESS for reviewers. Surface it
                  here instead of letting it be discovered in the admin list. */}
              {!completeSaved && (
                <div style={styles.saveWarn} role="status">
                  <span>
                    ⚠ Couldn&apos;t confirm completion with the server — this
                    verification may still show as <strong>IN_PROGRESS</strong>{" "}
                    for reviewers.
                    {txnId ? ` Reference ${txnId}.` : ""}
                  </span>
                  {sessionIdRef.current && (
                    <button
                      className="secondary"
                      style={styles.saveRetryBtn}
                      disabled={completeRetrying}
                      onClick={() => void retryComplete()}
                    >
                      {completeRetrying ? "Retrying…" : "Retry"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ---------- REPORT (after completion; avatar above says thanks) ---------- */}
          {state === "complete" && (
            <Report
              transactionId={txnId}
              userName={name}
              userPic={userPic}
              docs={docs}
              completedAt={completedAt}
              videoUrl={videoUrl}
              faceMatch={faceMatch}
              policyResults={policyResults}
              openQuestions={openQuestions}
            />
          )}
          </div>

          {/* ---------- RIGHT PANE: live conversation + doc details + monitoring ---------- */}
          <ConversationPane
            entries={entries}
            docs={docs}
            name={name}
            avatarName={avatarName}
            onRetry={retryDocument}
          />
        </div>
      )}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: { minHeight: "100dvh", padding: "1.5rem", maxWidth: 1440, margin: "0 auto" },
  // Two-column layout: the flow on the left, the wide live session pane right.
  mainGrid: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) minmax(420px, 480px)",
    gap: "1.5rem",
    alignItems: "start",
    marginTop: "0.5rem",
  },
  leftCol: { minWidth: 0, display: "flex", flexDirection: "column" },

  // Progress stepper
  stepper: {
    display: "flex",
    alignItems: "center",
    margin: "0.75rem 0 0.25rem",
  },
  stepItem: { display: "flex", alignItems: "center", flex: 1, minWidth: 0 },
  stepDot: {
    width: 26,
    height: 26,
    borderRadius: "50%",
    border: "1.5px solid var(--line-strong)",
    background: "var(--surface)",
    color: "var(--ink-faint)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: "0.78rem",
    fontWeight: 700,
    flexShrink: 0,
  },
  stepDotOn: {
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    color: "#fff",
    borderColor: "transparent",
  },
  stepLabel: {
    fontSize: "0.82rem",
    fontWeight: 600,
    color: "var(--ink-faint)",
    marginLeft: "0.5rem",
    whiteSpace: "nowrap",
  },
  stepLabelOn: { color: "var(--ink)" },
  stepLine: {
    flex: 1,
    height: 2,
    background: "var(--line)",
    borderRadius: 2,
    margin: "0 0.6rem",
    minWidth: 12,
  },
  stepLineOn: { background: "var(--primary)" },
  docPanel: {
    margin: "1rem 0 0",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-sm)",
  },
  docPanelHead: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "0.7rem 0.9rem",
    borderBottom: "1px solid var(--line)",
    background: "var(--cream-soft)",
  },
  docPanelTitle: { fontWeight: 700, fontSize: "0.85rem", display: "flex", gap: "0.4rem", alignItems: "center" },
  docPanelOpen: { fontSize: "0.78rem", fontWeight: 700, color: "var(--primary-ink)" },
  docViewer: {
    width: "100%",
    height: "min(58vh, 500px)",
    border: "none",
    background: "#fff",
    display: "block",
  },
  topbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "1rem",
    flexWrap: "wrap",
    paddingBottom: "1.25rem",
    marginBottom: "0.5rem",
    borderBottom: "1px solid var(--line)",
  },
  back: { color: "var(--ink-soft)", fontSize: "0.85rem" },
  startedRow: { display: "flex", gap: "0.75rem", alignItems: "center" },

  // Centered name entry
  intro: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    textAlign: "center",
    maxWidth: 480,
    margin: "10vh auto 0",
  },
  introTitle: { fontSize: "2.1rem", margin: "0.4rem 0 0.6rem" },
  introSub: { color: "var(--ink-soft)", margin: "0 0 1.8rem", fontSize: "1.05rem" },
  introForm: {
    display: "flex",
    flexDirection: "column",
    gap: "1rem",
    width: "100%",
    alignItems: "center",
  },
  introInput: {
    width: "100%",
    maxWidth: 360,
    textAlign: "center",
    fontSize: "1.1rem",
    padding: "0.9rem 1rem",
  },
  langToggle: {
    display: "flex",
    alignItems: "center",
    gap: "0.6rem",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  langToggleLabel: {
    fontSize: "0.8rem",
    fontWeight: 700,
    color: "var(--ink-soft)",
    textTransform: "uppercase",
    letterSpacing: "0.03em",
  },
  langPills: {
    display: "inline-flex",
    border: "1px solid var(--line, rgba(0,0,0,0.15))",
    borderRadius: 999,
    overflow: "hidden",
  },
  langPill: {
    border: "none",
    background: "transparent",
    padding: "0.5rem 1.1rem",
    fontSize: "0.95rem",
    cursor: "pointer",
    color: "var(--ink-soft)",
  },
  langPillActive: {
    background: "var(--accent, #2f6df6)",
    color: "#fff",
    fontWeight: 700,
  },
  docPicker: {
    width: "100%",
    maxWidth: 460,
    textAlign: "left",
    display: "flex",
    flexDirection: "column",
    gap: "0.4rem",
  },
  docPickerLabel: {
    fontSize: "0.8rem",
    fontWeight: 700,
    color: "var(--ink-soft)",
    margin: "0.2rem 0 0.1rem",
    textTransform: "uppercase",
    letterSpacing: "0.03em",
  },
  docOption: {
    display: "flex",
    alignItems: "center",
    gap: "0.6rem",
    padding: "0.6rem 0.75rem",
    border: "1.5px solid var(--line-strong)",
    borderRadius: "var(--radius-sm)",
    cursor: "pointer",
    background: "var(--surface)",
  },
  docOptionActive: {
    borderColor: "var(--primary)",
    boxShadow: "0 0 0 3px rgba(34,51,230,0.12)",
    background: "var(--cream-soft)",
  },
  docRadio: { width: 16, height: 16, accentColor: "var(--primary)", flexShrink: 0 },
  docName: { flex: 1, fontSize: "0.88rem", fontWeight: 600, wordBreak: "break-word" },
  docDownload: {
    fontSize: "0.76rem",
    fontWeight: 700,
    color: "var(--primary-ink)",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  startBtn: {
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    padding: "0.9rem 2.2rem",
    fontSize: "1.05rem",
    borderRadius: 999,
    boxShadow: "0 8px 24px rgba(34,51,230,0.28)",
    letterSpacing: "0.01em",
  },
  // The two start options sit side by side, stacking on narrow screens.
  startRow: {
    display: "flex",
    gap: "0.7rem",
    flexWrap: "wrap",
    alignItems: "center",
  },
  // Secondary weight: same size as the primary, but outlined rather than filled.
  startBtnAlt: {
    padding: "0.9rem 1.6rem",
    fontSize: "1.05rem",
    borderRadius: 999,
    letterSpacing: "0.01em",
  },
  pausedBanner: {
    margin: "0.6rem 0",
    padding: "0.65rem 0.9rem",
    borderRadius: "var(--radius-sm)",
    background: "rgba(168,106,18,0.14)",
    color: "var(--warn)",
    fontSize: "0.88rem",
    lineHeight: 1.45,
    textAlign: "center",
    fontWeight: 600,
  },
  otpForm: {
    display: "flex",
    gap: "0.6rem",
    alignItems: "center",
    justifyContent: "center",
    flexWrap: "wrap",
    margin: "0.8rem 0 0.4rem",
  },
  otpInput: {
    fontSize: "1.3rem",
    letterSpacing: "0.35em",
    textAlign: "center",
    padding: "0.7rem 1rem",
    width: "min(100%, 220px)",
    borderRadius: "var(--radius-sm)",
  },
  startHint: {
    margin: "0.6rem 0 0",
    fontSize: "0.82rem",
    color: "var(--ink-faint)",
  },
  avatarErrorBox: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "0.7rem",
    flexWrap: "wrap",
    margin: "0.6rem 0",
    padding: "0.6rem 0.85rem",
    borderRadius: "var(--radius-sm)",
    background: "rgba(168,106,18,0.12)",
    color: "var(--warn)",
    fontSize: "0.86rem",
    lineHeight: 1.45,
    textAlign: "center",
  },
  avatarErrorBtn: {
    fontSize: "0.8rem",
    padding: "0.3rem 0.75rem",
    whiteSpace: "nowrap",
  },
  verifying: { fontSize: "0.9rem", color: "var(--ink-soft)" },
  stopBtn: {
    background: "var(--surface)",
    color: "var(--danger)",
    border: "1.5px solid var(--line-strong)",
    padding: "0.5rem 1rem",
    fontSize: "0.85rem",
  },
  caption: {
    fontSize: "1.15rem",
    lineHeight: 1.5,
    color: "var(--ink)",
    minHeight: "1.6rem",
    margin: 0,
  },
  errorText: { color: "var(--danger)", fontSize: "0.9rem", margin: 0 },

  // Welcome/complete: a centered stage the avatar fills.
  soloWrap: { display: "flex", justifyContent: "center", marginTop: 0 },
  soloStage: {
    position: "relative",
    width: "100%",
    maxWidth: 460,
    aspectRatio: "1 / 1",
  },

  // Capture: a big video window (left) with the details panel (right).
  captureGrid: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) 300px",
    gap: "1.25rem",
    alignItems: "stretch",
    marginTop: "0.5rem",
  },
  stageCapture: {
    position: "relative",
    width: "100%",
    aspectRatio: "4 / 3",
    background: "#000",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-md)",
  },
  videoFill: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    objectFit: "cover",
  },
  // Selfie: a portrait video with an oval face guide.
  stageSelfie: {
    position: "relative",
    width: "100%",
    maxWidth: 460,
    aspectRatio: "3 / 4",
    background: "#000",
    borderRadius: "var(--radius)",
    overflow: "hidden",
    boxShadow: "var(--shadow-md)",
  },
  selfieGuide: {
    position: "absolute",
    left: "22%",
    top: "12%",
    width: "56%",
    height: "72%",
    border: "3px dashed rgba(255,255,255,0.8)",
    borderRadius: "50%",
    pointerEvents: "none",
  },
  // Complete: a small avatar tile (says thanks, then stops), report renders below.
  stageComplete: {
    position: "relative",
    width: 132,
    height: 132,
  },
  belowStage: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "0.75rem",
    textAlign: "center",
    marginTop: "1rem",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-sm)",
    padding: "1.1rem 1.25rem",
  },
  guideRect: {
    position: "absolute",
    border: "3px solid var(--primary)",
    borderRadius: 10,
    boxShadow: "0 0 0 100vmax rgba(0,0,0,0.35)",
    pointerEvents: "none",
  },
  cameraOverlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    padding: "1.5rem",
    color: "#f4f0e6",
    background: "rgba(0,0,0,0.6)",
    fontSize: "0.95rem",
  },
  captureControls: { display: "flex", alignItems: "center", gap: "1rem", flexWrap: "wrap" },
  stepTag: { fontSize: "0.8rem", color: "var(--ink-faint)" },
  saveWarn: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "0.7rem",
    flexWrap: "wrap",
    marginTop: "0.7rem",
    padding: "0.55rem 0.8rem",
    borderRadius: "var(--radius-sm)",
    background: "rgba(168,106,18,0.12)",
    color: "var(--warn)",
    fontSize: "0.84rem",
    lineHeight: 1.45,
    textAlign: "center",
  },
  saveRetryBtn: { fontSize: "0.78rem", padding: "0.3rem 0.7rem", whiteSpace: "nowrap" },

  completeBtns: {
    display: "flex",
    gap: "0.6rem",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  // Typed-answer form on the policy-discussion step.
  scanBadge: {
    position: "absolute",
    top: 12,
    left: 12,
    display: "inline-flex",
    alignItems: "center",
    gap: "0.45rem",
    fontSize: "0.78rem",
    fontWeight: 600,
    color: "#f4f0e6",
    background: "rgba(0,0,0,0.55)",
    padding: "0.3rem 0.6rem",
    borderRadius: 999,
  },
  scanDot: { width: 9, height: 9, borderRadius: "50%" },
  complete: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "1rem",
    textAlign: "center",
    maxWidth: 520,
    margin: "1rem auto 0",
  },
  successBadge: {
    width: 64,
    height: 64,
    borderRadius: "50%",
    background: "var(--success-bg)",
    color: "var(--success)",
    fontSize: "2rem",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontWeight: 700,
  },
  completeTitle: { fontSize: "1.8rem" },
  completeDocs: { width: "100%", maxHeight: 420, margin: "0.5rem 0 1rem" },
};
