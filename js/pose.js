// js/pose.js — on-device body detection helpers for PoseMuse V2.
//
// Everything here runs on the phone. No camera frame is uploaded.
// The model is loaded only when the camera screen opens. If it fails,
// the camera keeps working normally with the manual shutter.

const BUNDLE_PATH = new URL("../vendor/mediapipe/vision_bundle.mjs", import.meta.url).href;
const WASM_PATH = new URL("../vendor/mediapipe/wasm", import.meta.url).href;
const MODEL_PATH = new URL("../assets/models/pose_landmarker_lite.task", import.meta.url).href;

let detectorPromise = null;

/** Load the pose detector once. Returns a PoseLandmarker, or throws. */
export function loadPoseDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const vision = await import(BUNDLE_PATH);
      const files = await vision.FilesetResolver.forVisionTasks(WASM_PATH);
      for (const delegate of ["GPU", "CPU"]) {
        try {
          return await vision.PoseLandmarker.createFromOptions(files, {
            baseOptions: { modelAssetPath: MODEL_PATH, delegate },
            runningMode: "VIDEO",
            numPoses: 1,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          });
        } catch (_) {
          // Try the CPU delegate next.
        }
      }
      throw new Error("Pose detector could not start");
    })().catch((err) => {
      detectorPromise = null;
      throw err;
    });
  }
  return detectorPromise;
}

/** Smooth landmark jitter with an exponential moving average. */
export function smoothLandmarks(raw, prev, { alpha = 0.45 } = {}) {
  if (!Array.isArray(raw) || !raw.length) return prev || null;
  const next = raw.map((p) => ({ x: p.x, y: p.y, v: p.visibility ?? 1 }));
  if (!Array.isArray(prev) || prev.length !== next.length) return next;
  next.forEach((p, i) => {
    prev[i].x += (p.x - prev[i].x) * alpha;
    prev[i].y += (p.y - prev[i].y) * alpha;
    prev[i].v = p.v;
  });
  return prev;
}

/** True when a landmark is visible enough to trust. */
export function visible(point, min = 0.5) {
  return Boolean(point) && (point.visibility ?? 1) >= min;
}

/**
 * The person's head-to-feet height and feet position in camera space (0..1).
 * Returns null when the head or both ankles are not visible.
 */
export function computeSnap(P, { minVisibility = 0.5 } = {}) {
  if (!Array.isArray(P) || P.length < 33) return null;
  const nose = P[0], shL = P[11], shR = P[12], hipL = P[23], hipR = P[24];
  const anL = P[27], anR = P[28], heelL = P[29], heelR = P[30], toeL = P[31], toeR = P[32];
  if (!visible(nose, minVisibility) || !visible(anL, minVisibility) || !visible(anR, minVisibility)) {
    return null;
  }
  const shY = (shL.y + shR.y) / 2;
  const top = nose.y - (shY - nose.y) * 0.9; // the nose is not the top of the head
  const feet = [heelL, heelR, toeL, toeR].filter(Boolean).reduce((sum, p) => sum + p.y, 0) / 4;
  const cx = (hipL.x + hipR.x) / 2;
  return { cx, top, bottom: feet, height: feet - top, groundY: feet };
}

/** Returns a function that reports when the hips have been still for `ms`. */
export function makeSteadyTracker(ms = 1000, threshold = 0.01) {
  let prev = null;
  let since = 0;
  return function isSteady(P, now = 0) {
    if (!Array.isArray(P) || P.length < 25) return false;
    const hip = { x: (P[23].x + P[24].x) / 2, y: (P[23].y + P[24].y) / 2 };
    if (!prev) {
      prev = hip;
      since = now;
      return false;
    }
    const moved = Math.hypot(hip.x - prev.x, hip.y - prev.y);
    prev = hip;
    if (moved > threshold) since = now;
    return now - since >= ms;
  };
}

/**
 * True when the optional steady shutter should take a photo. This is only a
 * helper; it never blocks the manual shutter. A cooldown stops repeat shots.
 */
export function autoCaptureReady({ enabled = false, now = 0, pauseUntil = 0, snap = null, minHeight = 0.25 } = {}) {
  if (!enabled) return false;
  if (now < pauseUntil) return false;
  if (!snap) return false;
  return snap.height >= minHeight;
}

/** True when the hips have moved enough from `prev` to count as a new pose. */
export function hipsMoved(prev, P, threshold = 0.04) {
  if (!prev || !Array.isArray(P) || P.length < 25) return false;
  const x = (P[23].x + P[24].x) / 2;
  const y = (P[23].y + P[24].y) / 2;
  return Math.hypot(x - prev.x, y - prev.y) >= threshold;
}

/**
 * Vertical position of the hip line as a fraction of the image height.
 * Used by the optional Seat helper to line the mannequin's hips up with a
 * chair/couch seat that the user taps.
 */
export function hipFraction(P) {
  if (!Array.isArray(P) || P.length < 25) return null;
  const a = P[23], b = P[24];
  if (!a || !b) return null;
  const y = (a.y + b.y) / 2;
  if (!Number.isFinite(y)) return null;
  return y;
}

/**
 * Work out the mannequin offsets that put its hip line on the tapped point.
 * All numbers are stage CSS pixels. `hipFraction` is the hip position inside
 * the overlay image (0 = top, 1 = bottom); 0.58 is a sensible fallback.
 */
export function seatOffset({
  tapX = 0,
  tapY = 0,
  stageWidth = 0,
  stageHeight = 0,
  scalePct = 100,
  hipFraction = 0.58,
  baseHeightFraction = 0.78,
} = {}) {
  const overlayHeight = stageHeight * baseHeightFraction * (scalePct / 100);
  return {
    offsetX: Math.round(tapX - stageWidth / 2),
    offsetY: Math.round(tapY - stageHeight / 2 - overlayHeight * (hipFraction - 0.5)),
  };
}

/**
 * One plain framing hint, or null. Hints are advisory only and never block
 * the shutter. Priority: feet, headroom, distance, centre.
 */
export function framingHint(P, { minVisibility = 0.5 } = {}) {
  if (!Array.isArray(P) || P.length < 33) return null;
  const nose = P[0], anL = P[27], anR = P[28], hipL = P[23], hipR = P[24];
  if (!visible(anL, minVisibility) || !visible(anR, minVisibility) || Math.max(anL.y, anR.y) > 0.98) {
    return "Feet cut off — step back or lower the phone.";
  }
  if (visible(nose, minVisibility) && nose.y < 0.06) {
    return "Leave space above the head.";
  }
  const shY = (P[11].y + P[12].y) / 2;
  const top = nose.y - (shY - nose.y) * 0.9;
  const feet = (anL.y + anR.y) / 2;
  if (feet - top < 0.35) {
    return "Step a bit closer.";
  }
  const cx = (hipL.x + hipR.x) / 2;
  if (Math.abs(cx - 0.5) > 0.12) {
    return "Move to the centre.";
  }
  return null;
}

/**
 * The source rectangle of the camera frame that is actually visible after
 * `object-fit: cover` crops it to the stage shape.
 */
export function videoCropRect(videoWidth, videoHeight, stageWidth, stageHeight) {
  const displayAspect = stageWidth / stageHeight;
  let cropWidth = videoWidth;
  let cropHeight = videoHeight;
  let cropX = 0;
  let cropY = 0;
  if (videoWidth / videoHeight > displayAspect) {
    cropWidth = videoHeight * displayAspect;
    cropX = (videoWidth - cropWidth) / 2;
  } else {
    cropHeight = videoWidth / displayAspect;
    cropY = (videoHeight - cropHeight) / 2;
  }
  return { videoWidth, videoHeight, cropX, cropY, cropWidth, cropHeight, stageWidth, stageHeight };
}

/** Map one normalized camera point to stage pixels. */
export function mapToStage(point, rect, mirrored = false) {
  let x = (point.x * rect.videoWidth - rect.cropX) / rect.cropWidth;
  const y = (point.y * rect.videoHeight - rect.cropY) / rect.cropHeight;
  if (mirrored) x = 1 - x;
  return { x: x * rect.stageWidth, y: y * rect.stageHeight };
}

/** Body connections used by the faint on-screen guide. */
export const POSE_CONNECTIONS = Object.freeze([
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 29], [29, 31], [28, 30], [30, 32],
]);
