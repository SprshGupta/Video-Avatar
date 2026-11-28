"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  API_BASE_URL,
  AnalysisResult,
  CAPTURE_JPEG_QUALITY,
  computeCropRect,
  GUIDE_RECT,
  VIDEO_CONSTRAINTS,
} from "./constants";

interface CameraCaptureProps {
  /** The user's name, collected on the start screen. */
  userName: string;
}

type CameraStatus = "requesting" | "live" | "denied" | "error";
type AnalysisStatus = "idle" | "loading" | "done" | "error";

// Phase 2 wires a single document type; Phase 4 will drive this from the state
// machine (PAN, then Aadhaar, ...).
const DOCUMENT_TYPE = "pan";

const ISSUE_LABELS: Record<string, string> = {
  blurry: "Blurry",
  glare: "Glare",
  partial: "Partially out of frame",
  too_far: "Too far away",
  wrong_document: "Wrong document",
};

/**
 * Phase 1 camera loop: live webcam feed + centered guide rectangle overlay +
 * a Capture button that crops the current frame to the rectangle region and
 * shows the result in a preview panel beside the video.
 *
 * IMPORTANT: `navigator.mediaDevices.getUserMedia` only works over HTTPS or on
 * `localhost`. On any other origin (e.g. http://192.168.x.x) the browser
 * withholds the camera and this will fail — see the README for local HTTPS.
 */
export default function CameraCapture({ userName }: CameraCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [status, setStatus] = useState<CameraStatus>("requesting");
  const [errorMessage, setErrorMessage] = useState<string>("");
  // The cropped capture as a JPEG data URL (null until first capture).
  const [capturedImage, setCapturedImage] = useState<string | null>(null);

  // Analysis (Phase 2): result of POSTing the crop to /api/kyc/analyze.
  const [analysisStatus, setAnalysisStatus] = useState<AnalysisStatus>("idle");
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [analysisError, setAnalysisError] = useState<string>("");

  // Request the webcam once on mount, and tear it down on unmount.
  useEffect(() => {
    let cancelled = false;

    async function startCamera() {
      // getUserMedia is unavailable on insecure origins (non-HTTPS, non-localhost).
      if (!navigator.mediaDevices?.getUserMedia) {
        setStatus("error");
        setErrorMessage(
          "Camera API unavailable. Use HTTPS or localhost in a modern browser.",
        );
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia(VIDEO_CONSTRAINTS);
        if (cancelled) {
          // Component unmounted while we were awaiting permission — clean up.
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        setStatus("live");
      } catch (err) {
        if (cancelled) return;
        // Distinguish an explicit permission denial from other failures.
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError" || name === "SecurityError") {
          setStatus("denied");
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          setStatus("error");
          setErrorMessage("No camera device was found.");
        } else {
          setStatus("error");
          setErrorMessage(
            err instanceof Error ? err.message : "Could not access the camera.",
          );
        }
      }
    }

    startCamera();

    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  // Send a cropped JPEG data URL to the backend for readability + field extraction.
  const analyzeImage = useCallback(async (dataUrl: string) => {
    setAnalysisStatus("loading");
    setAnalysis(null);
    setAnalysisError("");
    try {
      const res = await fetch(`${API_BASE_URL}/api/kyc/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_base64: dataUrl, // backend accepts a full data URL
          document_type: DOCUMENT_TYPE,
        }),
      });
      if (!res.ok) {
        throw new Error(`Backend returned ${res.status}`);
      }
      const result: AnalysisResult = await res.json();
      setAnalysis(result);
      setAnalysisStatus("done");
    } catch (err) {
      setAnalysisStatus("error");
      setAnalysisError(
        err instanceof Error ? err.message : "Analysis request failed.",
      );
    }
  }, []);

  // Grab the current video frame, crop to the guide rectangle, store it, analyze.
  const handleCapture = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;

    const crop = computeCropRect(video.videoWidth, video.videoHeight);

    // Offscreen canvas sized to the crop region only.
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(crop.width);
    canvas.height = Math.round(crop.height);

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Draw only the rectangle region of the source video into the canvas.
    ctx.drawImage(
      video,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );

    const dataUrl = canvas.toDataURL("image/jpeg", CAPTURE_JPEG_QUALITY);
    setCapturedImage(dataUrl);
    void analyzeImage(dataUrl);
  }, [analyzeImage]);

  // Reset both the preview and any analysis result.
  const handleClear = useCallback(() => {
    setCapturedImage(null);
    setAnalysis(null);
    setAnalysisStatus("idle");
    setAnalysisError("");
  }, []);

  // Overlay rectangle position/size as CSS percentages, derived from the same
  // fractions used for the crop so the box and the capture always match.
  const overlayStyle: React.CSSProperties = {
    left: `${(GUIDE_RECT.centerXFraction - GUIDE_RECT.widthFraction / 2) * 100}%`,
    top: `${(GUIDE_RECT.centerYFraction - GUIDE_RECT.heightFraction / 2) * 100}%`,
    width: `${GUIDE_RECT.widthFraction * 100}%`,
    height: `${GUIDE_RECT.heightFraction * 100}%`,
  };

  return (
    <div>
      <p style={styles.hello}>
        Hello <strong>{userName}</strong> — hold your document inside the box and
        press Capture.
      </p>

      <div style={styles.columns}>
        {/* Live video + overlay */}
        <div style={styles.panel}>
          <div style={styles.videoWrap}>
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              style={styles.video}
            />

            {/* Guide rectangle overlay (purely visual; does not block the feed). */}
            {status === "live" && (
              <div style={{ ...styles.guideRect, ...overlayStyle }} />
            )}

            {/* Status overlays for non-live states. */}
            {status === "requesting" && (
              <div style={styles.statusOverlay}>Requesting camera access…</div>
            )}
            {status === "denied" && (
              <div style={{ ...styles.statusOverlay, ...styles.errorOverlay }}>
                <strong>Camera permission denied.</strong>
                <span>
                  Please allow camera access in your browser settings and reload
                  the page.
                </span>
              </div>
            )}
            {status === "error" && (
              <div style={{ ...styles.statusOverlay, ...styles.errorOverlay }}>
                <strong>Camera unavailable.</strong>
                <span>{errorMessage}</span>
              </div>
            )}
          </div>

          <div style={styles.controls}>
            <button onClick={handleCapture} disabled={status !== "live"}>
              Capture
            </button>
          </div>
        </div>

        {/* Preview panel */}
        <div style={styles.panel}>
          <h2 style={styles.panelTitle}>Preview</h2>
          <div style={styles.previewWrap}>
            {capturedImage ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={capturedImage}
                alt="Captured document"
                style={styles.previewImg}
              />
            ) : (
              <div style={styles.previewPlaceholder}>
                No capture yet. The cropped document will appear here.
              </div>
            )}
          </div>
          {capturedImage && (
            <div style={styles.controls}>
              <button className="secondary" onClick={handleClear}>
                Clear
              </button>
            </div>
          )}

          {/* Analysis result (Phase 2) */}
          {analysisStatus !== "idle" && (
            <div style={styles.analysis}>
              {analysisStatus === "loading" && (
                <p style={styles.dim}>Analyzing document…</p>
              )}

              {analysisStatus === "error" && (
                <p style={styles.error}>
                  Could not analyze: {analysisError}. Is the backend running on{" "}
                  {API_BASE_URL}?
                </p>
              )}

              {analysisStatus === "done" && analysis && (
                <>
                  <div
                    style={{
                      ...styles.readableBadge,
                      background: analysis.readable ? "#12331f" : "var(--danger-bg)",
                      color: analysis.readable ? "#5ee08a" : "#ff8a8a",
                    }}
                  >
                    {analysis.readable ? "✓ Readable" : "✗ Not readable"}
                  </div>

                  {analysis.reason && (
                    <p style={styles.dim}>Reason: {analysis.reason}</p>
                  )}

                  {analysis.issues.length > 0 && (
                    <div style={styles.issues}>
                      {analysis.issues.map((issue) => (
                        <span key={issue} style={styles.issueTag}>
                          {ISSUE_LABELS[issue] ?? issue}
                        </span>
                      ))}
                    </div>
                  )}

                  {analysis.fields && (
                    <dl style={styles.fields}>
                      <FieldRow label="Type" value={analysis.fields.document_type} />
                      <FieldRow label="Name" value={analysis.fields.name} />
                      <FieldRow label="Number" value={analysis.fields.number} />
                      <FieldRow label="DOB" value={analysis.fields.dob} />
                    </dl>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function FieldRow({ label, value }: { label: string; value: string | null }) {
  return (
    <>
      <dt style={styles.fieldLabel}>{label}</dt>
      <dd style={styles.fieldValue}>{value ?? <span style={styles.dim}>—</span>}</dd>
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  hello: {
    color: "var(--text-dim)",
    marginTop: 0,
  },
  columns: {
    display: "flex",
    gap: "1.5rem",
    flexWrap: "wrap",
    alignItems: "flex-start",
  },
  panel: {
    flex: "1 1 360px",
    minWidth: 320,
    background: "var(--panel)",
    border: "1px solid var(--panel-border)",
    borderRadius: "var(--radius)",
    padding: "1rem",
  },
  panelTitle: {
    margin: "0 0 0.75rem",
    fontSize: "1.1rem",
  },
  videoWrap: {
    position: "relative",
    width: "100%",
    aspectRatio: "4 / 3",
    background: "#000",
    borderRadius: 8,
    overflow: "hidden",
  },
  video: {
    width: "100%",
    height: "100%",
    objectFit: "cover",
    display: "block",
  },
  guideRect: {
    position: "absolute",
    border: "3px solid var(--accent)",
    borderRadius: 8,
    boxShadow: "0 0 0 100vmax rgba(0,0,0,0.35)",
    pointerEvents: "none",
  },
  statusOverlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    gap: "0.4rem",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    padding: "1.5rem",
    color: "var(--text)",
    background: "rgba(0,0,0,0.55)",
  },
  errorOverlay: {
    background: "var(--danger-bg)",
  },
  controls: {
    display: "flex",
    gap: "0.5rem",
    marginTop: "0.75rem",
  },
  previewWrap: {
    width: "100%",
    aspectRatio: "4 / 3",
    background: "#000",
    borderRadius: 8,
    overflow: "hidden",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  previewImg: {
    maxWidth: "100%",
    maxHeight: "100%",
    objectFit: "contain",
  },
  previewPlaceholder: {
    color: "var(--text-dim)",
    fontSize: "0.9rem",
    textAlign: "center",
    padding: "1.5rem",
  },
  analysis: {
    marginTop: "1rem",
    paddingTop: "1rem",
    borderTop: "1px solid var(--panel-border)",
  },
  dim: {
    color: "var(--text-dim)",
    fontSize: "0.9rem",
    margin: "0.3rem 0",
  },
  error: {
    color: "#ff8a8a",
    fontSize: "0.9rem",
    margin: "0.3rem 0",
  },
  readableBadge: {
    display: "inline-block",
    padding: "0.25rem 0.6rem",
    borderRadius: 6,
    fontSize: "0.85rem",
    fontWeight: 600,
  },
  issues: {
    display: "flex",
    flexWrap: "wrap",
    gap: "0.4rem",
    margin: "0.6rem 0",
  },
  issueTag: {
    fontSize: "0.8rem",
    padding: "0.2rem 0.5rem",
    borderRadius: 6,
    background: "#2a1618",
    color: "#ff8a8a",
  },
  fields: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "0.35rem 1rem",
    margin: "0.6rem 0 0",
  },
  fieldLabel: {
    color: "var(--text-dim)",
    fontSize: "0.85rem",
    margin: 0,
  },
  fieldValue: {
    margin: 0,
    fontSize: "0.9rem",
    wordBreak: "break-word",
  },
};
