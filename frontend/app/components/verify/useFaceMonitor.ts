"use client";

// Client-side face-movement monitoring via MediaPipe FaceLandmarker. Reports
// only MEANINGFUL, sustained movements (not the steady offset of a user looking
// at the on-screen avatar rather than the camera). Log-only; degrades silently
// if the model/WASM can't load.

import { useEffect, useRef } from "react";

type Dir = "center" | "left" | "right" | "up" | "down";

const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

const DETECT_INTERVAL_MS = 200; // ~5 fps
const EMIT_COOLDOWN_MS = 5000; // at most one highlight every 5s
const HEAD_TH = 0.09; // deviation from the ADAPTIVE baseline before it counts
const SUSTAIN_FRAMES = 5; // must persist this many frames (~1s) to report
const AWAY_FRAMES = 12; // ~2.4s of no face before "out of view"
const BASE_ALPHA = 0.02; // how fast the neutral baseline tracks the user

export function useFaceMonitor(
  videoRef: React.RefObject<HTMLVideoElement>,
  active: boolean,
  subjectName: string,
  onEvent: (message: string) => void,
  /** Called when the number of visible faces crosses 1, in either direction.
   *  Separate from onEvent because this is not a note for the report - the flow
   *  has to STOP while someone else is in shot, and resume when they leave. */
  onExtraFace?: (present: boolean) => void,
) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onExtraFaceRef = useRef(onExtraFace);
  onExtraFaceRef.current = onExtraFace;
  const nameRef = useRef(subjectName);
  nameRef.current = subjectName;

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let raf = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let landmarker: any = null;
    let lastDetect = 0;
    let lastEmit = 0;
    let reported: Dir = "center"; // last direction we announced
    let candidate: Dir = "center"; // direction seen in recent frames
    let candidateFrames = 0;
    let noFaceFrames = 0;
    let away = false;
    let faceCount = 1;
    let baseX = 0.5;
    let baseY = 0.5;
    let haveBase = false;

    const who = () => nameRef.current || "The user";
    const emit = (msg: string) => {
      const now = performance.now();
      if (now - lastEmit < EMIT_COOLDOWN_MS) return;
      lastEmit = now;
      onEventRef.current(msg);
    };

    (async () => {
      try {
        const vision = await import("@mediapipe/tasks-vision");
        const fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
        landmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL },
          runningMode: "VIDEO",
          numFaces: 2,
        });
      } catch {
        return; // monitoring unavailable — flow continues without it
      }
      if (disposed) {
        landmarker?.close?.();
        return;
      }

      const loop = () => {
        if (disposed) return;
        raf = requestAnimationFrame(loop);
        const video = videoRef.current;
        const now = performance.now();
        // videoWidth is checked as well as readyState: readyState reaches 2
        // before the frame has dimensions, and detecting on a zero-size frame
        // makes MediaPipe log "glReadPixelsRobustANGLE: Framebuffer is
        // incomplete: Attachment has zero size" on every attempt. Harmless, but
        // it buries the console at exactly the point you are trying to read it.
        if (
          !video ||
          video.readyState < 2 ||
          video.videoWidth === 0 ||
          now - lastDetect < DETECT_INTERVAL_MS
        )
          return;
        lastDetect = now;
        let res;
        try {
          res = landmarker.detectForVideo(video, now);
        } catch {
          return;
        }
        const faces = res?.faceLandmarks || [];

        // Second face appearing.
        if (faces.length !== faceCount) {
          if (faces.length > 1 && faceCount <= 1) {
            emit("Another face appeared in the frame");
            // Report the transition, not every frame: the flow pauses on true
            // and resumes on false, so it must not be re-triggered continuously.
            onExtraFaceRef.current?.(true);
          } else if (faces.length <= 1 && faceCount > 1) {
            emit("The frame is clear again");
            onExtraFaceRef.current?.(false);
          }
          faceCount = faces.length;
        }

        // Out of view (needs to persist to avoid flicker).
        if (faces.length === 0) {
          noFaceFrames += 1;
          if (!away && noFaceFrames >= AWAY_FRAMES) {
            away = true;
            emit(`${who()} moved out of the camera view`);
          }
          return;
        }
        if (away) {
          away = false;
          emit(`${who()} is back in view`);
        }
        noFaceFrames = 0;

        // Head direction vs a slowly-adapting neutral baseline. Because the
        // baseline always tracks the user, a steady posture (looking at the
        // avatar) is treated as neutral — only a real, sustained turn reports.
        const nose = faces[0][1];
        if (!haveBase) {
          baseX = nose.x;
          baseY = nose.y;
          haveBase = true;
        }
        const dx = nose.x - baseX;
        const dy = nose.y - baseY;
        let dir: Dir = "center";
        if (Math.abs(dx) > Math.abs(dy)) {
          if (dx > HEAD_TH) dir = "right";
          else if (dx < -HEAD_TH) dir = "left";
        } else if (dy > HEAD_TH) dir = "down";
        else if (dy < -HEAD_TH) dir = "up";

        // Adapt the baseline toward the current position at all times.
        baseX += (nose.x - baseX) * BASE_ALPHA;
        baseY += (nose.y - baseY) * BASE_ALPHA;

        // Require the direction to persist before reporting it once.
        if (dir === candidate) candidateFrames += 1;
        else {
          candidate = dir;
          candidateFrames = 1;
        }
        if (dir === "center") {
          reported = "center";
        } else if (candidateFrames >= SUSTAIN_FRAMES && dir !== reported) {
          reported = dir;
          const phrase =
            dir === "left" || dir === "right"
              ? `is moving their head to the ${dir}`
              : `is tilting their head ${dir}`;
          emit(`${who()} ${phrase}`);
        }
      };
      raf = requestAnimationFrame(loop);
    })();

    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      try {
        landmarker?.close?.();
      } catch {
        /* ignore */
      }
    };
  }, [active, videoRef]);
}
