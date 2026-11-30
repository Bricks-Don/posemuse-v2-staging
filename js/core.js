// js/core.js — pure, DOM-free helpers for PoseMuse V2.
// No browser APIs here, so it can be unit-tested with node --test.

export const OVERLAY_DEFAULTS = Object.freeze({ opacity: 45, scale: 100, rotation: 0 });

export const OVERLAY_LIMITS = Object.freeze({
  minOpacity: 20,
  maxOpacity: 80,
  minScale: 65,
  maxScale: 140,
  minRotation: -10,
  maxRotation: 10,
});

export function clampOverlay({
  opacity = OVERLAY_DEFAULTS.opacity,
  scale = OVERLAY_DEFAULTS.scale,
  rotation = OVERLAY_DEFAULTS.rotation,
} = {}) {
  return Object.freeze({
    opacity: Math.min(OVERLAY_LIMITS.maxOpacity, Math.max(OVERLAY_LIMITS.minOpacity, opacity)),
    scale: Math.min(OVERLAY_LIMITS.maxScale, Math.max(OVERLAY_LIMITS.minScale, scale)),
    rotation: Math.min(OVERLAY_LIMITS.maxRotation, Math.max(OVERLAY_LIMITS.minRotation, rotation)),
  });
}

export function filterPoses(
  poses,
  { category = "all", setting = "all" } = {},
  favourites = new Set(),
) {
  return poses.filter((p) => {
    const categoryOk =
      category === "all" ||
      (category === "favorites" ? favourites.has(p.id) : p.category === category);
    const settingOk =
      setting === "all" || p.tags.includes(setting) || (setting === "outdoor" && p.tags.includes("travel"));
    return categoryOk && settingOk;
  });
}

export function overlayDrawBox({
  frameWidth,
  frameHeight,
  overlayWidth,
  overlayHeight,
  scale = OVERLAY_DEFAULTS.scale,
  offsetX = 0,
  offsetY = 0,
  rotation = OVERLAY_DEFAULTS.rotation,
}) {
  const h = frameHeight * 0.78 * (scale / 100);
  const w = (h * overlayWidth) / overlayHeight;
  const cx = frameWidth / 2 + offsetX;
  const cy = frameHeight / 2 + offsetY;
  const rotationRad = (clampOverlay({ rotation }).rotation * Math.PI) / 180;
  return Object.freeze({ w, h, cx, cy, rotationRad });
}

// The saved photo should be un-mirrored unless the user deliberately chose Mirror.
// The automatic front-camera mirror is a preview-only thing; a deliberate Mirror tap is kept.
export function resolveSavedMirror({ mirrored = false, mirrorDeliberate = false } = {}) {
  return Boolean(mirrorDeliberate) && Boolean(mirrored);
}

/**
 * Build the ordered shoot queue from saved pose ids.
 * Unknown and not-ready poses are skipped, duplicates are ignored, and the
 * queue is capped so one shoot never grows past `max` poses.
 */
export function buildShootQueue(ids = [], poses = [], max = 8) {
  const byId = new Map((poses || []).map((p) => [p.id, p]));
  const seen = new Set();
  const queue = [];
  for (const id of ids || []) {
    if (seen.has(id)) continue;
    const pose = byId.get(id);
    if (!pose || pose.ready === false) continue;
    seen.add(id);
    queue.push(pose);
    if (queue.length >= max) break;
  }
  return queue;
}
