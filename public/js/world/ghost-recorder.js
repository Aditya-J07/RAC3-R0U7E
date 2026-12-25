/**
 * Ghost Run Recorder & Playback Interpolator.
 * Stores each map's fastest completed run (bestTimeS + pose frames) in localStorage.
 * Works across Play Alone, Race Against Bot, and Race Against Ghost.
 */

const LS_GHOST_PREFIX = 'rac3.ghost.';

export function getGhostRecord(mapId) {
  if (!mapId) return null;
  try {
    const raw = localStorage.getItem(LS_GHOST_PREFIX + mapId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.frames) || parsed.frames.length < 2 || !Number.isFinite(parsed.bestTimeS)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function hasGhostForMap(mapId) {
  return Boolean(getGhostRecord(mapId));
}

export function saveGhostRunIfBest(mapId, { timeS, carId, laps, mode, frames }) {
  if (!mapId || !Number.isFinite(timeS) || timeS <= 0 || !Array.isArray(frames) || frames.length < 2) {
    return { saved: false, isNewBest: false, bestTimeS: null };
  }
  const existing = getGhostRecord(mapId);
  const isNewBest = !existing || timeS < existing.bestTimeS;
  if (!isNewBest) {
    return { saved: false, isNewBest: false, prevBestS: existing.bestTimeS, bestTimeS: existing.bestTimeS };
  }

  // Compact numeric frame arrays [t, x, y, z, qx, qy, qz, qw]
  const compactFrames = frames.map((f) => [
    +Number(f[0]).toFixed(3),
    +Number(f[1]).toFixed(3),
    +Number(f[2]).toFixed(3),
    +Number(f[3]).toFixed(3),
    +Number(f[4]).toFixed(4),
    +Number(f[5]).toFixed(4),
    +Number(f[6]).toFixed(4),
    +Number(f[7]).toFixed(4)
  ]);

  const record = {
    mapId,
    bestTimeS: +Number(timeS).toFixed(2),
    carId: carId || 'ferrari',
    laps: Math.max(1, Number(laps) || 1),
    mode: mode || 'solo',
    savedAt: Date.now(),
    frames: compactFrames
  };

  try {
    localStorage.setItem(LS_GHOST_PREFIX + mapId, JSON.stringify(record));
    return {
      saved: true,
      isNewBest: true,
      prevBestS: existing ? existing.bestTimeS : null,
      bestTimeS: record.bestTimeS
    };
  } catch {
    // If localStorage is near quota, downsample frames by 2x and retry once
    try {
      const thinner = compactFrames.filter((_, idx) => idx % 2 === 0 || idx === compactFrames.length - 1);
      record.frames = thinner;
      localStorage.setItem(LS_GHOST_PREFIX + mapId, JSON.stringify(record));
      return {
        saved: true,
        isNewBest: true,
        prevBestS: existing ? existing.bestTimeS : null,
        bestTimeS: record.bestTimeS
      };
    } catch {
      return { saved: false, isNewBest: false, bestTimeS: existing ? existing.bestTimeS : null };
    }
  }
}

/**
 * Sample interpolated pose at tSec into Three.js Vector3 + Quaternion.
 * Returns { speedApprox, finished }.
 */
export function sampleGhostPose(frames, tSec, outPos, outQuat, tmpQuatA, tmpQuatB) {
  if (!frames || !frames.length) return { speedApprox: 0, finished: true };
  const n = frames.length;
  if (tSec <= frames[0][0]) {
    const f = frames[0];
    outPos.set(f[1], f[2], f[3]);
    outQuat.set(f[4], f[5], f[6], f[7]).normalize();
    return { speedApprox: 0, finished: false };
  }
  if (tSec >= frames[n - 1][0]) {
    const f = frames[n - 1];
    outPos.set(f[1], f[2], f[3]);
    outQuat.set(f[4], f[5], f[6], f[7]).normalize();
    return { speedApprox: 0, finished: true };
  }

  let lo = 0, hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid][0] <= tSec) lo = mid;
    else hi = mid;
  }
  const a = frames[lo];
  const b = frames[hi];
  const span = Math.max(1e-4, b[0] - a[0]);
  const alpha = Math.max(0, Math.min(1, (tSec - a[0]) / span));

  outPos.set(
    a[1] + (b[1] - a[1]) * alpha,
    a[2] + (b[2] - a[2]) * alpha,
    a[3] + (b[3] - a[3]) * alpha
  );
  tmpQuatA.set(a[4], a[5], a[6], a[7]).normalize();
  tmpQuatB.set(b[4], b[5], b[6], b[7]).normalize();
  outQuat.slerpQuaternions(tmpQuatA, tmpQuatB, alpha);

  const dist = Math.hypot(b[1] - a[1], b[2] - a[2], b[3] - a[3]);
  return { speedApprox: dist / span, finished: false };
}
