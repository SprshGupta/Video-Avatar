// -----------------------------------------------------------------------------
// SnapKYC — Phase 1 tunable constants
// -----------------------------------------------------------------------------
// The guide rectangle is where the user holds their document. Its size and
// position are expressed as fractions (0..1) of the video frame, so the overlay
// (CSS %) and the capture crop (intrinsic video pixels) stay in sync. Tweak
// these to reshape / reposition the box without touching any component logic.

export interface GuideRect {
  /** Width of the box as a fraction of the video width (0..1). */
  widthFraction: number;
  /** Height of the box as a fraction of the video height (0..1). */
  heightFraction: number;
  /** Center X as a fraction of the video width (0.5 = centered). */
  centerXFraction: number;
  /** Center Y as a fraction of the video height (0.5 = centered). */
  centerYFraction: number;
}

// A landscape box roughly matching a PAN/Aadhaar card's aspect ratio (~1.58:1),
// centered in the frame.
export const GUIDE_RECT: GuideRect = {
  widthFraction: 0.7,
  heightFraction: 0.44,
  centerXFraction: 0.5,
  centerYFraction: 0.5,
};

/** JPEG quality for the captured crop (0..1). */
export const CAPTURE_JPEG_QUALITY = 0.9;

/** Base URL of the FastAPI backend (Phase 2). Override with NEXT_PUBLIC_API_BASE_URL. */
export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000";

/** PIP view size (Phase 3). The avatar sits bottom-right at this width. */
export const AVATAR_PIP_WIDTH = 240;

// --- Language (multilingual) ---
// Language for the avatar's spoken lines AND the browser speech recognition.
// Default Hindi; set NEXT_PUBLIC_ASSISTANT_LANG=en to run the flow in English.
// The backend has a matching ASSISTANT_LANGUAGE (LLM) + TTS_LANGUAGE (voice) —
// keep all three in sync so text, audio, and recognition share one language.
export const ASSISTANT_LANG: "hi" | "en" =
  process.env.NEXT_PUBLIC_ASSISTANT_LANG === "en" ? "en" : "hi";

/** Web Speech API recognition locale, derived from ASSISTANT_LANG. */
export const RECOGNITION_LANG = ASSISTANT_LANG === "hi" ? "hi-IN" : "en-IN";

// --- Local dev mode ---
// Local-only shortcut for faster testing: the avatar just says "Hi {name}" and
// goes straight into verification, skipping the long welcome/policy preamble.
// Enable by setting NEXT_PUBLIC_LOCAL_MODE=true in frontend/.env.local (which is
// gitignored, so it never reaches production). Off/absent = normal greeting.
export const LOCAL_MODE = process.env.NEXT_PUBLIC_LOCAL_MODE === "true";

// Audio-only mode (local dev): skip the HeyGen visual avatar entirely — no token,
// no slow session.start(), no credits. Voice Live's TTS audio is played directly
// in the browser and the rest of the flow runs unchanged. Enable with
// NEXT_PUBLIC_AUDIO_ONLY=true in frontend/.env.local (gitignored).
export const AUDIO_ONLY = process.env.NEXT_PUBLIC_AUDIO_ONLY === "true";

// --- Analysis contract (mirrors the backend AnalysisResult) ---

export type IssueType =
  | "blurry"
  | "glare"
  | "partial"
  | "too_far"
  | "wrong_document"
  | "spoof_suspected";

export type Authenticity = "physical" | "screen" | "photocopy" | "unknown";

export interface ExtractedFields {
  document_type: string | null;
  name: string | null;
  number: string | null;
  dob: string | null;
}

export interface AnalysisResult {
  readable: boolean;
  issues: IssueType[];
  reason: string | null;
  fields: ExtractedFields | null;
  authenticity?: Authenticity | null;
  /** Normalized [x0,y0,x1,y1] of the ID number, for server-side redaction. */
  number_bbox?: number[] | null;
}

/** getUserMedia constraints — video + audio so the session recording has sound.
 *  (Speech recognition uses the Web Speech API separately, so both coexist.) */
export const VIDEO_CONSTRAINTS: MediaStreamConstraints = {
  video: { facingMode: "environment" },
  audio: true,
};

/**
 * Derive the crop rectangle in the video's intrinsic pixel space from the
 * fractional GUIDE_RECT. Used both for the capture crop and (via fractions) the
 * on-screen overlay, guaranteeing they line up.
 */
export function computeCropRect(
  videoWidth: number,
  videoHeight: number,
  rect: GuideRect = GUIDE_RECT,
): { x: number; y: number; width: number; height: number } {
  const width = rect.widthFraction * videoWidth;
  const height = rect.heightFraction * videoHeight;
  const x = rect.centerXFraction * videoWidth - width / 2;
  const y = rect.centerYFraction * videoHeight - height / 2;
  return { x, y, width, height };
}
