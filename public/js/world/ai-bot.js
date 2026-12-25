import * as THREE from 'three';
import { getMapNavGraph } from './ai-nav-data.js';
import { GROUPS } from './physics-world.js';
import { updateVehicleWheels } from './three-helpers.js';

const _fwd = new THREE.Vector3();
const _left = new THREE.Vector3();
const _up = new THREE.Vector3();
const _q = new THREE.Quaternion();

// Calibrated from real Rapier Skyline R34 measurements:
// topSpeed = 280.7 km/h (78.0 m/s), 0-100 = 3.38s, brakeDecel = 15.23 m/s^2, maxLatAcc = 13.7-14.3 m/s^2
const DIFFICULTY_PRESETS = {
  normal: {
    name: 'Normal',
    skill: 0.96,
    latG: 9.8,
    brakeDecel: 11.4,
    accelMax: 9.8,
    lookMin: 5.5,
    lookMax: 20.0,
    lookGain: 0.25,
    apexBias: 0.25,
    nitroChance: 0.80,
    nitroMinSpeed: 12,
    nitroRecharge: 8.5,
    overtakeMargin: 1.65,
    rubberMaxBoost: 0.14,
    rubberMaxSlow: 0.01
  },
  tryhard: {
    name: 'Try Hard',
    skill: 1.00,
    latG: 11.4,
    brakeDecel: 14.5,
    accelMax: 14.8,
    lookMin: 5.0,
    lookMax: 22.0,
    lookGain: 0.22,
    apexBias: 0.36,
    nitroChance: 0.98,
    nitroMinSpeed: 8,
    nitroRecharge: 12.0,
    overtakeMargin: 1.45,
    rubberMaxBoost: 0.18,
    rubberMaxSlow: 0.00
  }
};

// Track surface & elevation grip multipliers
const MAP_GRIP_SCALE = {
  tahiti: 0.72,
  alps: 0.80,
  la: 0.88,
  paris: 1.02,
  barcelona: 0.85,
  tokyo: 1.06,
  testcourse: 0.92
};

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

/**
 * Navigation-driven AI Racing Driver (Nissan Skyline R34).
 * Uses calibrated Rapier physics limits, precomputed multi-scale curvature
 * with backward braking propagation, tight adaptive Pure Pursuit + CTE
 * centering, committed overtaking, and latched anti-oscillation recovery.
 */
export function createAiBotDriver({
  physicsWorldObj,
  glbWorld,
  activeCheckpoints = [],
  mapId = 'alps',
  totalLaps = 3,
  difficulty = 'normal',
  rapierVeh,
  botMesh,
  navGraph: passedNavGraph = null
}) {
  const diffKey = (difficulty === 'tryhard') ? 'tryhard' : 'normal';
  const cfg = DIFFICULTY_PRESETS[diffKey];
  const gripScale = MAP_GRIP_SCALE[mapId] ?? 0.84;

  const navGraph = passedNavGraph || getMapNavGraph(mapId);
  const closedLoop = navGraph ? navGraph.closedLoop : (glbWorld?.def?.mode === 'loop' || mapId === 'paris' || mapId === 'tokyo');
  const isRandom10 = (mapId === 'barcelona' && activeCheckpoints.length > 0);

  const routeNodes = (navGraph && navGraph.nodes?.length)
    ? navGraph.nodes
    : buildFallbackNodes(glbWorld);

  const N = routeNodes.length;
  const spec = rapierVeh.state.spec;
  const baseTopMs = (spec.topSpeedKmh / 3.6) * cfg.skill * 1.04; // Skyline with upgrades reaches ~280 km/h; skill scales target pace
  const wheelbase = Math.abs((spec.glb?.frontZ || 1.42) - (spec.glb?.rearZ || -1.28));
  const maxSteerRad = spec.tyres?.maxSteerRad || 0.44;
  const RAPIER = physicsWorldObj?.RAPIER;
  const world = physicsWorldObj?.world;
  const barrierCat = (GROUPS.BARRIER >>> 16) & 0xffff;
  const MASK_BARRIER = (((0xffff << 16) | barrierCat) >>> 0);

  // Compute multi-scale Menger curvature & backward/forward speed profile once
  const localKappa = new Float32Array(N);
  const vProfile = new Float32Array(N);
  const segDistNext = new Float32Array(N);

  (function buildSpeedProfile() {
    if (!N) return;
    const carGripFactor = clamp((spec.tyres?.latGrip || 1.38) / 1.38, 1.0, 1.18);
    const effLatG = cfg.latG * gripScale * carGripFactor;
    const effBrake = cfg.brakeDecel * gripScale * clamp(carGripFactor * 1.05, 1.0, 1.18);

    const menger = (a, b, c) => {
      const abx = b.x - a.x, abz = b.z - a.z;
      const bcx = c.x - b.x, bcz = c.z - b.z;
      const acx = c.x - a.x, acz = c.z - a.z;
      const l1 = Math.hypot(abx, abz), l2 = Math.hypot(bcx, bcz), l3 = Math.hypot(acx, acz);
      const denom = l1 * l2 * l3;
      if (denom < 1e-2) return 0;
      const cross2 = abx * bcz - abz * bcx;
      return (2.0 * cross2) / denom;
    };

    const rawKappa = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p1 = routeNodes[closedLoop ? (i - 1 + N) % N : Math.max(0, i - 1)];
      const p0 = routeNodes[i];
      const p2 = routeNodes[closedLoop ? (i + 1) % N : Math.min(N - 1, i + 1)];
      segDistNext[i] = Math.max(0.5, Math.hypot(p2.x - p0.x, p2.z - p0.z));
      const m1 = routeNodes[closedLoop ? (i - 2 + N) % N : Math.max(0, i - 2)];
      const m2 = routeNodes[closedLoop ? (i + 2) % N : Math.min(N - 1, i + 2)];
      const w1 = routeNodes[closedLoop ? (i - 4 + N) % N : Math.max(0, i - 4)];
      const w2 = routeNodes[closedLoop ? (i + 4) % N : Math.min(N - 1, i + 4)];

      const k2 = menger(m1, p0, m2);
      const k4 = menger(w1, p0, w2);
      // Preserve true curvature of sharp hairpins (heading swing > ~28 deg over 2 segments) without amplifying +-10m straight jitter
      const v1x = p0.x - p1.x, v1z = p0.z - p1.z, v2x = p2.x - p0.x, v2z = p2.z - p0.z;
      const l1 = Math.hypot(v1x, v1z), l2 = Math.hypot(v2x, v2z);
      let kHairpin = 0;
      if (l1 > 1.5 && l2 > 1.5) {
        const dot = (v1x * v2x + v1z * v2z) / (l1 * l2);
        if (dot < 0.88) kHairpin = menger(p1, p0, p2);
      }
      const absK = Math.max(Math.abs(k2), Math.abs(k4), Math.abs(kHairpin), Math.abs(p0.kappa || 0) * 0.90);
      rawKappa[i] = (Math.abs(kHairpin) >= Math.abs(k2) ? Math.sign(kHairpin) : Math.sign(k2)) * absK;
    }

    for (let i = 0; i < N; i++) {
      const p0 = routeNodes[i];
      const km1 = Math.abs(rawKappa[closedLoop ? (i - 1 + N) % N : Math.max(0, i - 1)]);
      const kp1 = Math.abs(rawKappa[closedLoop ? (i + 1) % N : Math.min(N - 1, i + 1)]);
      const smoothAbsK = Math.max(0.22 * km1 + 0.56 * Math.abs(rawKappa[i]) + 0.22 * kp1, Math.abs(rawKappa[i]) * 0.85, Math.abs(p0.kappa || 0) * 0.90);
      localKappa[i] = Math.sign(rawKappa[i]) * smoothAbsK;

      let vMax = Math.sqrt(effLatG / Math.max(0.0012, smoothAbsK));
      if ((p0.widthL + p0.widthR) < 6.4 || Math.min(p0.widthL, p0.widthR) < 2.0) {
        vMax = Math.min(vMax, 38.0);
      }
      if (p0.isRamp && Math.min(p0.widthL, p0.widthR) < 4.5) {
        vMax *= 0.88;
      }
      if (mapId === 'tahiti') vMax = Math.min(vMax, 38.0); // smooth fast gravel rally pace
      vProfile[i] = Math.min(baseTopMs, Math.max(6.2, vMax));
    }

    // Backward braking propagation passes (2 passes around closed loop so start/finish also sees Turn 1!)
    const passes = closedLoop ? 2 : 1;
    for (let pass = 0; pass < passes; pass++) {
      for (let i = N - 1; i >= 0; i--) {
        if (!closedLoop && i === N - 1) continue;
        const nextIdx = (i + 1) % N;
        const vNext = vProfile[nextIdx];
        const vAllow = Math.sqrt(vNext * vNext + 2.0 * effBrake * segDistNext[i]);
        if (vAllow < vProfile[i]) vProfile[i] = vAllow;
      }
    }
    // Forward acceleration envelope (gentle sanity cap)
    for (let pass = 0; pass < passes; pass++) {
      for (let i = 0; i < N; i++) {
        if (!closedLoop && i === N - 1) break;
        const nextIdx = (i + 1) % N;
        const vAllow = Math.sqrt(vProfile[i] * vProfile[i] + 2.0 * cfg.accelMax * segDistNext[i]);
        if (vAllow < vProfile[nextIdx]) vProfile[nextIdx] = vAllow;
      }
    }
  })();

  // Bind each active checkpoint strictly matching horizontal + vertical proximity
  const cpBindings = activeCheckpoints.map((cp, ci) => {
    let bestIdx = 0;
    let bestScore = Infinity;
    const cy = cp.y ?? 0;
    for (let i = 0; i < N; i++) {
      const nd = routeNodes[i];
      const dXZ = Math.hypot(cp.x - nd.x, cp.z - nd.z);
      const dy = Math.abs(cy - nd.y);
      const sc = dXZ + (dy > 3.5 ? dy * 25 : dy * 3.0);
      if (sc < bestScore) { bestScore = sc; bestIdx = i; }
    }
    let latOffset = 0;
    if (navGraph?.candidates && cp.id) {
      const cand = navGraph.candidates.find(c => c.id === cp.id);
      if (cand) latOffset = cand.latOffset || 0;
    }
    return { ci, cp, nodeIdx: bestIdx, latOffset };
  });

  const race = {
    difficulty: diffKey,
    lap: 1,
    cpIndex: 0,
    finished: false,
    finishTime: 0,
    elapsed: 0,
    loopVisited: new Set([0]),
    nitro: 100,
    nitroActive: false,
    recoveries: 0,
    reverseTimer: 0,
    lastInput: { throttle: 0, brake: 0, steer: 0, handbrake: false, nitro: false }
  };

  let curNodeIdx = 0;
  let lastSegIdx = routeNodes[0]?.segIdx ?? 0;
  let lookTarget = routeNodes[0] ? { x: routeNodes[0].x, y: routeNodes[0].y, z: routeNodes[0].z } : { x: 0, y: 0, z: 0 };
  let targetKmh = 120;
  let overtakeSide = 0;
  let overtakeCommitTimer = 0;

  // Anti-oscillation progress & recovery state
  let progressAnchorPos = { x: 0, y: 0, z: 0 };
  let progressWindowT = 0;
  let noProgressAccum = 0;
  let unstickTimer = 0;
  let unstickSteer = 0;
  let unstickCooldown = 0;
  let unstickAttempts = 0;
  let unstickAnchorIdx = 0;
  let flipTimer = 0;
  let offPathTimer = 0;
  let recoveryCooldown = 0;

  let steerFiltered = 0;
  let throttleFiltered = 0;
  let smokeAcc = 0;

  function buildFallbackNodes(gw) {
    const raw = (gw?.routePoints?.length ? gw.routePoints : [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }]);
    return raw.map((p, idx) => {
      const nxt = raw[(idx + 1) % raw.length];
      let tx = nxt.x - p.x, tz = nxt.z - p.z;
      const l = Math.hypot(tx, tz) || 1;
      tx /= l; tz /= l;
      return {
        idx, segIdx: 0, localIdx: idx, x: p.x, y: p.y, z: p.z,
        tx, tz, lx: -tz, lz: tx, widthL: 8, widthR: 8, width: 16,
        kappa: 0, isBridge: false, isRamp: false, isOverlapZone: false, s: idx * 12
      };
    });
  }

  function advanceIdx(idx, steps) {
    if (!N) return 0;
    if (closedLoop) return ((idx + steps) % N + N) % N;
    return clamp(idx + steps, 0, N - 1);
  }

  function findNearestNodeAtElevation(pos, fwdX, fwdZ, prevIdx) {
    if (!N) return 0;
    let bestIdx = prevIdx;
    let bestScore = Infinity;
    let minGeoDist = Infinity;
    // Sequential search window (-3..+7) prevents skipping across hairpin medians (e.g., Tahiti 35->39)
    const back = 3, ahead = 7;
    for (let step = -back; step <= ahead; step++) {
      const i = advanceIdx(prevIdx, step);
      const nd = routeNodes[i];
      const dy = Math.abs(pos.y - nd.y);
      const rampSlopeOk = nd.isRamp && dy < 16.0;
      if (dy > 5.5 && !rampSlopeOk) continue;
      const dXZ = Math.hypot(pos.x - nd.x, pos.z - nd.z);
      const geo = dXZ + dy * 2.5;
      if (geo < minGeoDist) minGeoDist = geo;
      const align = nd.tx * fwdX + nd.tz * fwdZ;
      const dirPen = align < -0.25 ? 24 : 0;
      const backPen = step < 0 ? Math.abs(step) * 3.5 : 0;
      const sc = dXZ + (dy > 4.5 ? dy * 4.0 : dy * 2.5) + dirPen + backPen;
      if (sc < bestScore) { bestScore = sc; bestIdx = i; }
    }

    if (minGeoDist > 24.0) {
      let gBest = bestIdx, gScore = bestScore;
      const cpTargetIdx = cpBindings[race.cpIndex]?.nodeIdx;
      for (let i = 0; i < N; i++) {
        const nd = routeNodes[i];
        const dXZ = Math.hypot(pos.x - nd.x, pos.z - nd.z);
        if (dXZ > 80.0) continue; // NEVER teleport across the map to an unrelated same-Y node!
        const dy = Math.abs(pos.y - nd.y);
        if (dy > 6.0 && !nd.isRamp) continue;
        const align = nd.tx * fwdX + nd.tz * fwdZ;
        const dirPen = align < -0.1 ? 18 : 0;
        const hopDist = closedLoop ? Math.min(Math.abs(i - prevIdx), N - Math.abs(i - prevIdx)) : Math.abs(i - prevIdx);
        const hopPen = hopDist > 12 ? (hopDist - 12) * 1.8 : 0;
        let cpBias = 0;
        if (cpTargetIdx !== undefined) {
          const distFwd = closedLoop ? ((cpTargetIdx - i + N) % N) : Math.abs(cpTargetIdx - i);
          if (distFwd > N * 0.65) cpBias = 35;
        }
        const sc = dXZ + dy * 5.0 + dirPen + hopPen + cpBias;
        if (sc < gScore) { gScore = sc; gBest = i; }
      }
      bestIdx = gBest;
    }
    return bestIdx;
  }

  function localizeOnGraph(pos, fwdX, fwdZ) {
    curNodeIdx = findNearestNodeAtElevation(pos, fwdX, fwdZ, curNodeIdx);
    lastSegIdx = routeNodes[curNodeIdx]?.segIdx ?? lastSegIdx;
  }

  function reset(pose) {
    race.lap = 1;
    race.cpIndex = 0;
    race.finished = false;
    race.finishTime = 0;
    race.elapsed = 0;
    race.loopVisited = new Set([0]);
    race.nitro = 100;
    race.nitroActive = false;
    race.reverseTimer = 0;
    overtakeSide = 0;
    overtakeCommitTimer = 0;
    progressWindowT = 0;
    noProgressAccum = 0;
    unstickTimer = 0;
    unstickCooldown = 0;
    unstickAttempts = 0;
    unstickAnchorIdx = 0;
    flipTimer = 0;
    offPathTimer = 0;
    recoveryCooldown = 0;
    steerFiltered = 0;
    throttleFiltered = 0;
    curNodeIdx = 0;
    if (pose) {
      rapierVeh.teleportPose(pose.x, pose.y, pose.z, pose.yaw || 0, { gear: 1 });
      progressAnchorPos = { x: pose.x, y: pose.y, z: pose.z };
      localizeOnGraph(pose, Math.sin(pose.yaw || 0), Math.cos(pose.yaw || 0));
    }
  }

  function performRecovery(pos) {
    let recIdx = advanceIdx(curNodeIdx, 2);
    let bestD = Infinity;
    for (let step = 1; step <= 12; step++) {
      const i = advanceIdx(curNodeIdx, step);
      const nd = routeNodes[i];
      if (!nd || Math.min(nd.widthL, nd.widthR) < 1.8) continue;
      const dy = Math.abs(pos.y - nd.y);
      if (dy > 9.0 && flipTimer < 0.5 && !nd.isRamp) continue;
      const d = Math.hypot(pos.x - nd.x, pos.z - nd.z) + dy * 2;
      if (d < bestD) { bestD = d; recIdx = i; }
    }
    const rn = routeNodes[recIdx] || routeNodes[curNodeIdx] || { x: pos.x, y: pos.y, z: pos.z, tx: 0, tz: 1, widthL: 4, widthR: 4, lx: -1, lz: 0 };
    const safeShift = clamp(((rn.widthL || 4) - (rn.widthR || 4)) * 0.35, -3.5, 3.5);
    const rx = rn.x + (rn.lx ?? -rn.tz) * safeShift;
    const rz = rn.z + (rn.lz ?? rn.tx) * safeShift;
    const ry = Math.atan2(rn.tx, rn.tz);
    rapierVeh.teleportPose(rx, rn.y + 0.55, rz, ry, { gear: 1 });
    if (rapierVeh.state?.chassis && diffKey === 'tryhard') {
      rapierVeh.state.chassis.setLinvel({ x: rn.tx * 12.0, y: 0, z: rn.tz * 12.0 }, true);
    }
    curNodeIdx = recIdx;
    lastSegIdx = rn.segIdx ?? lastSegIdx;
    race.recoveries++;
    noProgressAccum = 0;
    progressWindowT = 0;
    progressAnchorPos = { x: rx, y: rn.y, z: rz };
    unstickTimer = 0;
    unstickAttempts = 0;
    unstickCooldown = 2.4;
    race.reverseTimer = 0;
    flipTimer = 0;
    offPathTimer = 0;
    recoveryCooldown = 2.5;
    overtakeSide = 0;
  }

  function stepAiControl(dt, playerPos, opts = {}) {
    const st = rapierVeh.state;
    const pos = st.currPos;
    _q.copy(st.currQuat);
    _fwd.set(0, 0, 1).applyQuaternion(_q).normalize();
    _left.set(1, 0, 0).applyQuaternion(_q).normalize();
    _up.set(0, 1, 0).applyQuaternion(_q).normalize();

    const fl = Math.hypot(_fwd.x, _fwd.z) || 1;
    const fux = _fwd.x / fl, fuz = _fwd.z / fl;
    const ll = Math.hypot(_left.x, _left.z) || 1;
    const lux = _left.x / ll, luz = _left.z / ll;

    const shouldHold = Boolean(opts.holdOnGrid) || (opts.raceStarted === false) || Boolean(opts.raceFinished) || race.finished;
    const deferWorldStep = Boolean(opts.deferWorldStep);

    if (shouldHold) {
      progressAnchorPos = { x: pos.x, y: pos.y, z: pos.z };
      const inp = { transmission: 'auto', throttle: 0, brake: 0, steer: 0, handbrake: true, nitro: false, deferWorldStep };
      race.lastInput = inp;
      rapierVeh.step(dt, inp);
      return;
    }

    race.elapsed += dt;
    if (recoveryCooldown > 0) recoveryCooldown = Math.max(0, recoveryCooldown - dt);
    if (unstickCooldown > 0) unstickCooldown = Math.max(0, unstickCooldown - dt);
    if (overtakeCommitTimer > 0) overtakeCommitTimer = Math.max(0, overtakeCommitTimer - dt);

    localizeOnGraph(pos, fux, fuz);
    const curNode = routeNodes[curNodeIdx];
    const speedMs = st.speedMs || 0;

    // 1. Flip & Anti-Oscillation Net-Progress Stuck Recovery
    if (_up.y < 0.45) flipTimer += dt;
    else flipTimer = Math.max(0, flipTimer - dt * 2.5);

    const cte = curNode ? ((pos.x - curNode.x) * curNode.lx + (pos.z - curNode.z) * curNode.lz) : 0;
    const distFromCenterXZ = curNode ? Math.hypot(pos.x - curNode.x, pos.z - curNode.z) : 0;
    const roadHalfW = curNode ? Math.max(curNode.widthL, curNode.widthR) : 8.0;
    const outOfCorridor = curNode && (distFromCenterXZ > roadHalfW + 5.5 || (pos.y < curNode.y - 6.5 && !curNode.isRamp));
    const wrongWay = curNode && ((curNode.tx * fux + curNode.tz * fuz) < -0.35 && speedMs > 2.0);
    if (outOfCorridor || wrongWay) offPathTimer += dt;
    else offPathTimer = Math.max(0, offPathTimer - dt * 1.5);

    // Rolling 1.0s net displacement tracker (prevents reverse-forward velocity from hiding a wall pin!)
    progressWindowT += dt;
    if (progressWindowT >= 1.0) {
      const moved = Math.hypot(pos.x - progressAnchorPos.x, pos.z - progressAnchorPos.z);
      if (moved < 2.4 || outOfCorridor) {
        noProgressAccum += progressWindowT;
      } else {
        noProgressAccum = 0;
        const fwdProg = closedLoop ? ((curNodeIdx - unstickAnchorIdx + N) % N) : (curNodeIdx - unstickAnchorIdx);
        if (unstickAttempts > 0 && fwdProg >= 2 && fwdProg < N * 0.5) {
          unstickAttempts = 0;
        }
      }
      progressAnchorPos = { x: pos.x, y: pos.y, z: pos.z };
      progressWindowT = 0;
    } else if (outOfCorridor) {
      noProgressAccum += dt * 1.8;
    }

    if (recoveryCooldown <= 0) {
      if (flipTimer >= 0.75 || offPathTimer >= 2.1 || noProgressAccum >= 2.9 || unstickAttempts >= 2 || pos.y < ((glbWorld?.minSafeY ?? -90) - 8)) {
        performRecovery(pos);
        const inp = { transmission: 'auto', throttle: 1.0, brake: 0, steer: 0, handbrake: false, nitro: false, deferWorldStep };
        race.lastInput = inp;
        rapierVeh.step(dt, inp);
        return;
      }

      if (unstickTimer <= 0 && unstickCooldown <= 0 && noProgressAccum >= 1.15 && !outOfCorridor) {
        if (unstickAttempts === 0) unstickAnchorIdx = curNodeIdx;
        unstickTimer = 1.05;
        unstickAttempts++;
        const dxC = (curNode?.x ?? pos.x) - pos.x, dzC = (curNode?.z ?? pos.z) - pos.z;
        const leftErr = dxC * lux + dzC * luz;
        unstickSteer = leftErr >= 0 ? -0.7 : 0.7; // reverse turns rear opposite to target side
      }
    }

    if (unstickTimer > 0) {
      unstickTimer = Math.max(0, unstickTimer - dt);
      race.reverseTimer = unstickTimer;
      if (unstickTimer === 0) {
        unstickCooldown = 2.6;
        progressAnchorPos = { x: pos.x, y: pos.y, z: pos.z };
        progressWindowT = 0;
      }
      const inp = { transmission: 'auto', throttle: 0, brake: 0.85, steer: unstickSteer, handbrake: false, nitro: false, deferWorldStep };
      race.lastInput = inp;
      rapierVeh.step(dt, inp);
      return;
    } else {
      race.reverseTimer = 0;
    }

    // 2. Precomputed Calibrated Speed Target (+ speed-only rubber banding if player present)
    const nextNodeIdx = advanceIdx(curNodeIdx, 1);
    let vTarget = Math.min(vProfile[curNodeIdx] || baseTopMs, vProfile[nextNodeIdx] || baseTopMs);

    if (playerPos && N > 0) {
      const pIdx = findNearestNodeAtElevation(playerPos, fux, fuz, curNodeIdx);
      let deltaNodes = pIdx - curNodeIdx;
      if (closedLoop) {
        if (deltaNodes > N * 0.5) deltaNodes -= N;
        if (deltaNodes < -N * 0.5) deltaNodes += N;
      }
      const gapM = deltaNodes * 10.0;
      if (gapM > 25) {
        const boost = Math.min(cfg.rubberMaxBoost, (gapM - 25) / 220 * cfg.rubberMaxBoost);
        vTarget *= (1.0 + boost);
      } else if (gapM < -40) {
        const slow = Math.min(cfg.rubberMaxSlow, (-gapM - 40) / 250 * cfg.rubberMaxSlow);
        vTarget *= (1.0 - slow);
      }
      vTarget = Math.min(vTarget, (spec.topSpeedKmh / 3.6) * 1.05);
    }

    targetKmh = vTarget * 3.6;

    // 3. Tight Adaptive Look-Ahead Pure Pursuit + Cross-Track Correction
    let maxLocalKappa = Math.abs(localKappa[curNodeIdx] || 0);
    for (let s = 1; s <= 5; s++) {
      const ak = Math.abs(localKappa[advanceIdx(curNodeIdx, s)] || 0);
      if (ak > maxLocalKappa) maxLocalKappa = ak;
    }
    let lookDist = clamp(cfg.lookMin + speedMs * cfg.lookGain, cfg.lookMin, cfg.lookMax);
    lookDist /= (1.0 + maxLocalKappa * 16.0);
    if (mapId === 'tahiti') lookDist *= 0.76;
    lookDist = Math.max(4.6, lookDist);

    let lookIdx = curNodeIdx;
    let dWalk = 0;
    let turnAccum = 0;
    let pWalk = curNode;
    for (let s = 1; s < Math.min(18, N); s++) {
      const ni = advanceIdx(curNodeIdx, s);
      const nn = routeNodes[ni];
      const segD = Math.hypot(nn.x - pWalk.x, nn.z - pWalk.z);
      dWalk += segD;
      // Stop lookahead at tight hairpins (cumulative heading swing > ~60 deg) so we don't aim across a U-turn median!
      const hdot = clamp(curNode.tx * nn.tx + curNode.tz * nn.tz, -1, 1);
      turnAccum = Math.acos(hdot);
      pWalk = nn;
      lookIdx = ni;
      if (dWalk >= lookDist || turnAccum > 1.05) break;
    }
    const targetNode = routeNodes[lookIdx] || curNode;

    // 4. Racing Line, Overtaking & Short-Range Wall Safety
    let lateralTarget = 0;
    const apexK = localKappa[advanceIdx(curNodeIdx, 2)] || 0;
    if (mapId !== 'tahiti' && Math.abs(apexK) > 0.012 && Math.min(targetNode.widthL, targetNode.widthR) > 7.5) {
      const maxShift = Math.min(2.0, targetNode.width * 0.12);
      lateralTarget = Math.sign(apexK) * maxShift * cfg.apexBias;
    }

    // Centering bias: smoothly pull back toward centerline when off-center (stronger on narrow rally tracks)
    const cteThresh = mapId === 'tahiti' ? 0.45 : 0.85;
    const cteGain = mapId === 'tahiti' ? 0.72 : 0.56;
    if (Math.abs(cte) > cteThresh) {
      lateralTarget -= clamp(cte * cteGain, -4.2, 4.2);
    }

    const curBind = cpBindings[race.cpIndex];
    if (curBind && Math.abs(curBind.latOffset) > 1.2) {
      const dCp = Math.hypot(curBind.cp.x - pos.x, curBind.cp.z - pos.z);
      if (dCp < 80) {
        const blend = clamp(1.0 - dCp / 80, 0, 1);
        lateralTarget = lateralTarget * (1 - blend) + curBind.latOffset * blend;
      }
    }

    if (playerPos) {
      const pdx = playerPos.x - pos.x, pdz = playerPos.z - pos.z;
      const pdy = Math.abs(playerPos.y - pos.y);
      const fwdDist = pdx * fux + pdz * fuz;
      const leftDist = pdx * lux + pdz * luz;
      if (pdy < 3.5 && fwdDist > 1.5 && fwdDist < 22.0 && Math.abs(leftDist) < 3.4) {
        if (overtakeCommitTimer <= 0 || overtakeSide === 0) {
          const roomL = (targetNode.widthL - cfg.overtakeMargin) - leftDist;
          const roomR = (targetNode.widthR - cfg.overtakeMargin) + leftDist;
          overtakeSide = (leftDist >= 0 ? (roomR > 2.2 ? -1 : 1) : (roomL > 2.2 ? 1 : -1));
          overtakeCommitTimer = 1.9;
        }
        lateralTarget += overtakeSide * 3.0;
      }
    }

    // Context-based 5-ray obstacle avoidance (speed-scaled fan across [-0.42..+0.42] rad)
    const fy = pos.y - 0.14;
    const fx0 = pos.x + fux * 1.6, fz0 = pos.z + fuz * 1.6;
    const rayLen = clamp(7.0 + speedMs * 0.24, 7.0, 20.0);
    const castShortRay = (ox, oy, oz, dx, dy, dz, md) => {
      if (!RAPIER || !world) return null;
      const len = Math.hypot(dx, dy, dz) || 1;
      const h = world.castRay(new RAPIER.Ray({ x: ox, y: oy, z: oz }, { x: dx / len, y: dy / len, z: dz / len }), md, true, RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC, MASK_BARRIER);
      return (h && h.timeOfImpact <= md) ? h.timeOfImpact : null;
    };
    const fanAngles = [-0.42, -0.20, 0.0, 0.20, 0.42];
    let leftDanger = 0, rightDanger = 0, centerDist = null;
    for (let fi = 0; fi < fanAngles.length; fi++) {
      const ang = fanAngles[fi];
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const rdx = fux * ca + lux * sa;
      const rdz = fuz * ca + luz * sa;
      const md = ang === 0 ? rayLen : rayLen * (Math.abs(ang) > 0.3 ? 0.62 : 0.85);
      const d = castShortRay(fx0 + lux * sa * 0.9, fy, fz0 + luz * sa * 0.9, rdx, _fwd.y * 0.5, rdz, md);
      if (d !== null) {
        const w = (md - d) / md;
        if (ang > 0.05) leftDanger = Math.max(leftDanger, w);
        else if (ang < -0.05) rightDanger = Math.max(rightDanger, w);
        else centerDist = d;
      }
    }
    if (leftDanger > rightDanger + 0.04) {
      lateralTarget -= clamp(leftDanger * 4.2, 0, 3.8);
    } else if (rightDanger > leftDanger + 0.04) {
      lateralTarget += clamp(rightDanger * 4.2, 0, 3.8);
    }
    const wallDangerBrake = (centerDist !== null && centerDist < rayLen * 0.48 && speedMs > 16)
      ? clamp((rayLen * 0.48 - centerDist) / (rayLen * 0.48), 0.15, 0.85)
      : 0;

    const minLat = -(Math.max(0.4, targetNode.widthR - cfg.overtakeMargin));
    const maxLat = Math.max(0.4, targetNode.widthL - cfg.overtakeMargin);
    lateralTarget = clamp(lateralTarget, Math.min(minLat, maxLat), Math.max(minLat, maxLat));

    lookTarget = {
      x: targetNode.x + targetNode.lx * lateralTarget,
      y: targetNode.y,
      z: targetNode.z + targetNode.lz * lateralTarget
    };

    // 5. Pure Pursuit Steering compensated for physics-world speed-sensitive lockMax & curvedSteer!
    const dxT = lookTarget.x - pos.x;
    const dzT = lookTarget.z - pos.z;
    const localZ = dxT * fux + dzT * fuz;
    const localX = dxT * lux + dzT * luz;

    const spdNorm = Math.min(1, Math.abs(speedMs) / 72);
    const spdCurve = spdNorm * spdNorm * (3 - 2 * spdNorm) * 0.45 + Math.pow(spdNorm, 0.72) * 0.55;
    const hiScale = spec.tyres?.highSpeedSteerScale ?? 0.41;
    const effLockMax = maxSteerRad * (1.0 - (1.0 - hiScale) * spdCurve);

    let rawSteer = 0;
    if (localZ < -0.5) {
      rawSteer = localX >= 0 ? 1.0 : -1.0;
    } else {
      const ld2 = Math.max(6.0, localX * localX + localZ * localZ);
      const pursuitKappa = (2.0 * localX) / ld2;
      const targetSteerAngle = Math.atan(wheelbase * pursuitKappa);
      const u = clamp(targetSteerAngle / Math.max(0.10, effLockMax), -1, 1);
      // Slight boost compensates physics-world nonlinear curvedSteer (0.70*s + 0.30*s^1.45)
      rawSteer = Math.sign(u) * Math.min(1.0, Math.pow(Math.abs(u), 0.88) * 1.12);
    }

    const slipRad = ((st.slipAngleDeg || 0) * Math.PI) / 180;
    if (Math.abs(slipRad) > 0.16 && speedMs > 10) {
      rawSteer = clamp(rawSteer - slipRad * 0.30, -1, 1);
    }

    // Light smoothing only (physics-world already smooths steerCurrent at steerRiseRate!)
    steerFiltered += (rawSteer - steerFiltered) * Math.min(1, dt * 18.0);

    // 6. Smooth Throttle, Forward-Safe Braking & Nitro
    const errSpeed = (race.nitroActive ? vTarget * 1.15 : vTarget) - speedMs;
    const fwdDot = st.chassis?.linvel ? (st.chassis.linvel().x * fux + st.chassis.linvel().z * fuz) : speedMs;
    let rawThrottle = 0;
    let rawBrake = 0;

    if (wallDangerBrake > 0.2) {
      rawBrake = Math.max(rawBrake, wallDangerBrake);
      rawThrottle = 0;
    } else if (errSpeed >= 0.3 || fwdDot < 1.5 || st.gear < 0) {
      rawThrottle = clamp(Math.max(0.66, errSpeed / 3.0), 0.52, 1.0);
    } else if (errSpeed > -1.4) {
      rawThrottle = clamp(0.45 + errSpeed * 0.25, 0.0, 0.65);
    } else if (fwdDot > 2.8) {
      rawBrake = clamp((-errSpeed - 1.0) / 5.2, 0.15, 1.0);
    }

    if (Math.abs(steerFiltered) > 0.62 && speedMs > 20 && rawThrottle > 0.55) {
      rawThrottle *= 0.76;
    }

    throttleFiltered += (rawThrottle - throttleFiltered) * Math.min(1, dt * 14.0);

    const alignedStraight = Math.abs(steerFiltered) < 0.18 && maxLocalKappa < 0.011 && rawBrake <= 0.05 && errSpeed > -1.0;
    if (!race.nitroActive && race.nitro > 25 && alignedStraight && speedMs > cfg.nitroMinSpeed && Math.random() < cfg.nitroChance) {
      race.nitroActive = true;
    }
    if (race.nitroActive) {
      race.nitro = Math.max(0, race.nitro - 22 * dt);
      if (race.nitro <= 1 || Math.abs(steerFiltered) > 0.24 || rawBrake > 0.08) race.nitroActive = false;
    } else {
      race.nitro = Math.min(100, race.nitro + (cfg.nitroRecharge || 8.0) * dt);
    }

    const inp = {
      transmission: 'auto',
      throttle: throttleFiltered,
      brake: rawBrake,
      steer: steerFiltered,
      handbrake: false,
      nitro: race.nitroActive,
      deferWorldStep
    };
    race.lastInput = inp;
    rapierVeh.step(dt, inp);
  }

  function updateProgress() {
    if (race.finished) return { finishedNow: false, finished: true };
    const pos = rapierVeh.state.currPos;
    const cps = activeCheckpoints;

    if (cps && cps.length && (glbWorld?.def?.hasCheckpoints || isRandom10 || mapId === 'paris' || mapId === 'tokyo')) {
      const target = cps[race.cpIndex];
      if (target) {
        const dy = Math.abs((target.y ?? pos.y) - pos.y);
        const trigR = Math.max(target.radius || 18, (target.gateW ? target.gateW * 0.55 : 18));
        if (Math.hypot(pos.x - target.x, pos.z - target.z) <= trigR && dy < 7.0) {
          race.cpIndex++;
          if (race.cpIndex >= cps.length) {
            if (isRandom10 || (glbWorld?.def?.mode === 'route' && !closedLoop)) {
              race.finished = true;
              race.finishTime = race.elapsed;
              return { finishedNow: true, finished: true };
            }
            race.cpIndex = 0;
            race.lap++;
            if (race.lap > totalLaps) {
              race.finished = true;
              race.finishTime = race.elapsed;
              return { finishedNow: true, finished: true };
            }
          }
        }
      }
    } else {
      // Loop tracks (Alps, Tahiti, LA) — match car-racing.js 4-quarter route progression + finish proximity
      const sp = glbWorld?.spawn || routeNodes[0] || { x: pos.x, z: pos.z };
      const finishDist = Math.hypot(sp.x - pos.x, sp.z - pos.z);
      const quarter = Math.min(3, Math.floor((curNodeIdx / Math.max(1, N)) * 4));
      race.loopVisited.add(quarter);
      if (race.loopVisited.size >= 3 && finishDist < 36) {
        race.loopVisited.clear();
        race.loopVisited.add(0);
        race.lap++;
        if (race.lap > totalLaps) {
          race.finished = true;
          race.finishTime = race.elapsed;
          return { finishedNow: true, finished: true };
        }
      }
    }
    return { finishedNow: false, finished: false };
  }

  function getProgressScore() {
    if (race.finished) return 1e9 - (race.finishTime || 0);
    const pos = rapierVeh?.state?.currPos || { x: 0, z: 0 };
    if (activeCheckpoints.length && (glbWorld?.def?.hasCheckpoints || isRandom10 || mapId === 'paris' || mapId === 'tokyo')) {
      const cur = activeCheckpoints[race.cpIndex] || activeCheckpoints[0];
      const cpDistNow = cur ? Math.hypot(cur.x - pos.x, cur.z - pos.z) : 0;
      return race.lap * 1000000 + race.cpIndex * 10000 - cpDistNow;
    }
    const frac = curNodeIdx / Math.max(1, N);
    return race.lap * 1000000 + race.loopVisited.size * 10000 + frac * 2500;
  }

  function syncVisual(alpha = 1, frameDt = 0.016, spawnSmokeFn = null, surfDef = null) {
    if (!botMesh || !rapierVeh) return;
    const st = rapierVeh.state;
    const px = st.prevPos.x + (st.currPos.x - st.prevPos.x) * alpha;
    const py = st.prevPos.y + (st.currPos.y - st.prevPos.y) * alpha;
    const pz = st.prevPos.z + (st.currPos.z - st.prevPos.z) * alpha;
    botMesh.position.set(px, py, pz);
    botMesh.quaternion.slerpQuaternions(st.prevQuat, st.currQuat, alpha);

    const bw = botMesh.userData?.bodyWrap;
    if (bw && typeof st.visualOffsetY === 'number') {
      bw.position.y = st.visualOffsetY;
    }
    updateVehicleWheels(botMesh, st);

    if (spawnSmokeFn && frameDt > 0 && st.groundedCount > 0) {
      const rate = st.isDrifting ? 26 : (surfDef?.particle === 'dust' && st.speedMs > 8 ? 14 : 0);
      if (rate > 0) {
        smokeAcc += rate * frameDt;
        if (smokeAcc >= 1) {
          const n = Math.min(3, Math.floor(smokeAcc));
          smokeAcc -= n;
          for (let i = 0; i < n; i++) {
            spawnSmokeFn(botMesh.position, st.isDrifting ? 1.0 : 0.6);
          }
        }
      } else {
        smokeAcc = 0;
      }
    }
  }

  function getNavDebugState() {
    return {
      pos: { x: rapierVeh.state.currPos.x, y: rapierVeh.state.currPos.y, z: rapierVeh.state.currPos.z },
      segIdx: lastSegIdx,
      curNodeIdx,
      curNode: routeNodes[curNodeIdx] || null,
      lookTarget,
      overtakeSide,
      speedKmh: Math.round(rapierVeh.state.speedKmh || 0),
      targetKmh: Math.round(targetKmh || 0)
    };
  }

  return {
    race,
    reset,
    stepAiControl,
    updateProgress,
    getProgressScore,
    syncVisual,
    getNavDebugState
  };
}
