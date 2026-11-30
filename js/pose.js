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

/** Grab a small grayscale frame from a video element. */
export async function grabGray(video, width = 120) {
  const height = Math.max(1, Math.round(width * (video.videoHeight || 3) / (video.videoWidth || 4)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  return { gray, W: width, H: height };
}

/** Scene scan: grab a few frames, average them, find anchors/floor/seats. */
export async function scanScene(video, { frames = 4, width = 120, seats = [] } = {}) {
  const framesList = [];
  for (let i = 0; i < frames; i++) {
    framesList.push(analyzeFrame(await grabGray(video, width)));
    if (i < frames - 1) await new Promise((r) => setTimeout(r, 150));
  }
  const scene = averageFrames(framesList);
  const anchors = findAnchors(scene);
  const floorY = findFloorY(scene);
  const clutter = Array.from(scene.clutter);
  const light = Array.from(scene.light);
  return { ...scene, anchors, floorY, clutter, light, seats, W: scene.W, H: scene.H };
}

/** Body connections used by the faint on-screen guide. */
export const POSE_CONNECTIONS = Object.freeze([
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 29], [29, 31], [28, 30], [30, 32],
]);

/* ====================================================================== */
/* SCENE SCAN + PLACEMENT (from the Scene-Aware Upgrade Pack)            */
/* Pure helpers only; the camera glue lives in js/app.js.                 */
/* ====================================================================== */

export const STRIP_COUNT = 10;

/** Sobel-ish edge coverage on a small grayscale frame. Pure: { gray, W, H }. */
export function analyzeFrame({ gray = new Float32Array(0), W = 1, H = 1, threshold = 60 } = {}) {
  const vf = new Float32Array(Math.max(1, W));
  const hf = new Float32Array(Math.max(1, H));
  const clutter = new Float32Array(STRIP_COUNT);
  const light = new Float32Array(STRIP_COUNT);
  const cnt = new Float32Array(STRIP_COUNT);
  for (let y = 1; y < Math.max(2, H - 1); y++) {
    for (let x = 1; x < Math.max(2, W - 1); x++) {
      const i = y * W + x;
      const gx = -gray[i - W - 1] - 2 * gray[i - 1] - gray[i + W - 1] + gray[i - W + 1] + 2 * gray[i + 1] + gray[i + W + 1];
      const gy = -gray[i - W - 1] - 2 * gray[i - W] - gray[i - W + 1] + gray[i + W - 1] + 2 * gray[i + W] + gray[i + W + 1];
      const ax = Math.abs(gx) / 4;
      const ay = Math.abs(gy) / 4;
      const s = Math.min(STRIP_COUNT - 1, Math.floor((x / W) * STRIP_COUNT));
      cnt[s] += 1;
      light[s] += gray[i];
      if (ax > threshold || ay > threshold) clutter[s] += 1;
      if (ax > threshold && ay < ax * 0.5) vf[x] += 1 / Math.max(1, H);
      if (ay > threshold && ax < ay * 0.5) hf[y] += 1 / Math.max(1, W);
    }
  }
  for (let s = 0; s < STRIP_COUNT; s++) clutter[s] /= cnt[s] || 1;
  for (let s = 0; s < STRIP_COUNT; s++) light[s] /= cnt[s] || 1;
  return { vf, hf, clutter, light, W, H };
}

export function averageFrames(list = []) {
  const n = list.length || 1;
  const out = {
    vf: new Float32Array(list[0]?.vf?.length || 1),
    hf: new Float32Array(list[0]?.hf?.length || 1),
    clutter: new Float32Array(list[0]?.clutter?.length || STRIP_COUNT),
    light: new Float32Array(list[0]?.light?.length || STRIP_COUNT),
    // Keep the frame size: floor and anchor detection need it.
    W: list[0]?.W ?? 1,
    H: list[0]?.H ?? 1,
  };
  for (const f of list) {
    for (let i = 0; i < out.vf.length; i++) out.vf[i] += f.vf ? f.vf[i] : 0;
    for (let i = 0; i < out.hf.length; i++) out.hf[i] += f.hf ? f.hf[i] : 0;
    for (let i = 0; i < out.clutter.length; i++) out.clutter[i] += f.clutter ? f.clutter[i] : 0;
    for (let i = 0; i < out.light.length; i++) out.light[i] += f.light ? f.light[i] : 0;
  }
  for (let i = 0; i < out.vf.length; i++) out.vf[i] /= n;
  for (let i = 0; i < out.hf.length; i++) out.hf[i] /= n;
  for (let i = 0; i < out.clutter.length; i++) out.clutter[i] /= n;
  for (let i = 0; i < out.light.length; i++) out.light[i] /= n;
  return out;
}

/** Candidate vertical anchors: wall corners / pillars / door frames. */
export function findAnchors({ vf = new Float32Array(0), W = 1, minCoverage = 0.35 } = {}) {
  const sm = vf.map((v, i) => ((vf[i - 1] ?? v) + v + (vf[i + 1] ?? v)) / 3);
  const peaks = [];
  for (let x = 2; x < Math.max(3, W - 2); x++) {
    if (sm[x] > minCoverage && sm[x] >= sm[x - 1] && sm[x] >= sm[x + 1]) peaks.push({ x: x / W, strength: sm[x] });
  }
  peaks.sort((a, b) => b.strength - a.strength);
  const kept = [];
  for (const p of peaks) { if (kept.every((k) => Math.abs(k.x - p.x) > 0.08)) kept.push(p); }
  return kept.slice(0, 4);
}

/** Floor line from the strongest clear horizontal edge. */
export function findFloorY({ hf = new Float32Array(0), H = 1 } = {}) {
  // The floor can sit anywhere in the lower half of the picture: high when the
  // camera looks down, low when it looks level. Search from the middle down,
  // and lean towards the lowest strong edge (the floor is usually the last big
  // horizontal line, below shelves, tables and baseboards).
  const start = Math.floor(H * 0.4);
  let best = -1;
  let bestScore = 0;
  for (let y = start; y < H; y++) {
    const edge = hf[y] || 0;
    if (edge < 0.02) continue;
    const depth = (y - start) / Math.max(1, H - start);
    const score = edge * (0.75 + 0.25 * depth);
    if (score > bestScore) { bestScore = score; best = y; }
  }
  return best < 0 ? 0.9 : best / H;
}

function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

/** One suggested placement plan for a pose. */
export function suggestPlanFor(pose = {}, scene = {}) {
  if (pose.type === "vertical") {
    if (!scene.anchors || !scene.anchors.length) return null;
    const w = pose.widthRatio ?? 0.3;
    let best = null;
    for (const a of scene.anchors) {
      for (const flip of [false, true]) {
        const lean = pose.lean === "left" ? (flip ? "right" : "left") : (flip ? "left" : "right");
        const cx = lean === "right" ? a.x - w * 0.45 : a.x + w * 0.45;
        if (cx < 0.12 || cx > 0.88) continue;
        const s = stripScore(scene, cx);
        if (!best || s > best.score) best = { cx, flip, score: s, reason: "next to a pillar, door frame or wall edge" };
      }
    }
    if (!best) return null;
    const floorY = clamp(scene.floorY ?? 0.8, 0.45, 0.97);
    return { pose, cx: best.cx, bottom: floorY, h: 0.58, flip: best.flip, score: best.score, reason: best.reason };
  }
  if (pose.type === "seat") {
    const seats = scene.seats || [];
    if (!seats.length) return null;
    const seat = [...seats].sort((a, b) => b.score * b.w * b.h - a.score * a.w * a.h)[0];
    const h = clamp(seat.h * 1.35, 0.3, 0.7);
    const hip = { x: seat.x + seat.w / 2, y: seat.y + seat.h * 0.2 };
    const anchor = pose.hipAnchor ?? { x: 0.5, y: 0.5 };
    const bottom = clamp(hip.y + (1 - anchor.y) * h, 0.4, 0.98);
    return { pose, cx: hip.x, bottom, h, flip: false, score: 0.9 * (seat.score ?? 0.9), reason: `sit on the ${seat.label || "seat"}` };
  }
  const strip = pickCleanStrip(scene);
  const score = strip.score;
  const floorY = clamp(scene.floorY ?? 0.8, 0.45, 0.97);
  return { pose, cx: strip.x, bottom: floorY, h: 0.6, flip: false, score, reason: "clean area, centred for the pose" };
}

function stripScore(scene, x) {
  const s = Math.min(STRIP_COUNT - 1, Math.floor(x * STRIP_COUNT));
  const centerDist = Math.abs(x - 0.5);
  const clutter = scene.clutter?.[s] ?? 0;
  const light = scene.light?.[s] ?? 0;
  return (1 - clutter) - 0.25 * centerDist - lightPenalty(light);
}

export function pickCleanStrip(scene) {
  let best = null;
  for (let s = 0; s < STRIP_COUNT; s++) {
    const x = (s + 0.5) / STRIP_COUNT;
    const score = (1 - (scene.clutter?.[s] ?? 0)) - lightPenalty(scene.light?.[s] ?? 0) - 0.2 * Math.abs(x - 0.5);
    if (!best || score > best.score) best = { s, x, clutter: scene.clutter?.[s] ?? 0, score };
  }
  return best;
}

function lightPenalty(l) { return (l > 235 || l < 25 ? 0.5 : 0); }

/** Suggest up to `count` placement plans, best first, with variety. */
export function suggestPoses(scene, poses = [], count = 3, exclude = new Set()) {
  const plans = [];
  for (const p of poses) {
    if (exclude.has(p.id)) continue;
    const plan = suggestPlanFor(p, scene);
    if (plan) plans.push(plan);
  }
  plans.sort((a, b) => b.score - a.score);
  const picked = [];
  const types = new Set();
  for (const pl of plans) { if (!types.has(pl.pose.type) && picked.length < count) { picked.push(pl); types.add(pl.pose.type); } }
  for (const pl of plans) { if (picked.indexOf(pl) === -1 && picked.length < count) picked.push(pl); }
  return picked.slice(0, count);
}

/** Cycler for "cycle poses 1/3" and "more poses". */
export function createCycler(scene, poses = [], count = 3) {
  const shown = new Set();
  let batch = [];
  let i = 0;
  const load = () => {
    batch = suggestPoses(scene, poses, count, shown);
    if (!batch.length) { shown.clear(); batch = suggestPoses(scene, poses, count, shown); }
    batch.forEach((b) => shown.add(b.pose.id));
    i = 0;
  };
  load();
  return {
    current: () => batch[i] || null,
    label: () => `${i + 1}/${batch.length}`,
    cycle: () => { i = (i + 1) % batch.length; return batch[i]; },
    more: () => { load(); return batch[0]; },
  };
}

/** Apply a placement plan to the mannequin state (Placed mode). Returns the one-line tip. */
export function applyPlacement(plan = null) {
  if (!plan) return null;
  return { ...plan, tip: plan.reason || "" };
}
