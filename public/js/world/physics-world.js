import { THREE } from './three-helpers.js';
import { SURFACE_DEFS, DRIVING_MODES, VEHICLE_CONFIGS, evalTorqueCurve } from './vehicle-configs.js';

export const FIXED_DT = 1 / 60;

// Explicit 16-bit collision categories & filter masks for Rapier InteractionGroups
export const COLLISION_CAT = {
  ROAD:      0x0001, // Drivable road, bridges, ramps
  TERRAIN:   0x0002, // Drivable shoulder grass/gravel/snow
  BARRIER:   0x0004, // Solid walls, parapets, guardrails, bridge ceilings
  CHASSIS:   0x0008, // Car chassis dynamic cuboid collider
  WHEEL_RAY: 0x0010, // Suspension raycast query filter
  TRIGGER:   0x0020, // Sensors (checkpoints / boosts)
  OTHER:     0x0040  // Remote vehicles / dynamic props
};

export function makeInteractionGroups(membershipMask, filterMask) {
  return (((membershipMask & 0xffff) << 16) | (filterMask & 0xffff)) >>> 0;
}

export const GROUPS = {
  ROAD:        makeInteractionGroups(COLLISION_CAT.ROAD,      COLLISION_CAT.CHASSIS | COLLISION_CAT.WHEEL_RAY | COLLISION_CAT.OTHER),
  TERRAIN:     makeInteractionGroups(COLLISION_CAT.TERRAIN,   COLLISION_CAT.CHASSIS | COLLISION_CAT.WHEEL_RAY | COLLISION_CAT.OTHER),
  BARRIER:     makeInteractionGroups(COLLISION_CAT.BARRIER,   COLLISION_CAT.CHASSIS | COLLISION_CAT.OTHER),
  CHASSIS:     makeInteractionGroups(COLLISION_CAT.CHASSIS,   COLLISION_CAT.ROAD | COLLISION_CAT.TERRAIN | COLLISION_CAT.BARRIER | COLLISION_CAT.CHASSIS | COLLISION_CAT.OTHER),
  WHEEL_QUERY: makeInteractionGroups(COLLISION_CAT.WHEEL_RAY, COLLISION_CAT.ROAD | COLLISION_CAT.TERRAIN)
};

let _rapierProm = null;
export async function initRapier() {
  if (!_rapierProm) {
    _rapierProm = import('/vendor/rapier/rapier.mjs').then(async (mod) => {
      const RAPIER = mod.default || mod;
      if (typeof RAPIER.init === 'function') await RAPIER.init();
      return RAPIER;
    });
  }
  return _rapierProm;
}

/**
 * Extract world-space triangles from a Three.js Mesh, splitting upward drivable triangles
 * (ny > upNormalMin) from vertical walls / soffits (which act as BARRIER colliders so
 * car chassis glide off walls and wheels never climb walls or bridge undersides).
 */
function splitMeshTriangles(mesh, upNormalMin = 0.36, doubleSidedWalls = false) {
  const geo = mesh.geometry;
  const pos = geo && geo.attributes && geo.attributes.position;
  if (!pos) return { upVerts: [], upIdx: [], wallVerts: [], wallIdx: [] };

  mesh.updateMatrixWorld(true);
  const m4 = mesh.matrixWorld;
  const idxAttr = geo.index;
  const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(pos.count / 3);

  const upVerts = [];
  const upIdx = [];
  const wallVerts = [];
  const wallIdx = [];

  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), n = new THREE.Vector3();

  for (let t = 0; t < triCount; t++) {
    const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
    const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;

    v0.fromBufferAttribute(pos, i0).applyMatrix4(m4);
    v1.fromBufferAttribute(pos, i1).applyMatrix4(m4);
    v2.fromBufferAttribute(pos, i2).applyMatrix4(m4);

    if (!Number.isFinite(v0.x + v1.x + v2.x + v0.y + v1.y + v2.y + v0.z + v1.z + v2.z)) continue;

    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    n.crossVectors(e1, e2);
    const lenSq = n.lengthSq();
    if (lenSq < 1e-9) continue; // skip degenerate zero-area triangles
    const ny = n.y / Math.sqrt(lenSq);

    if (ny >= upNormalMin) {
      const base = upVerts.length / 3;
      upVerts.push(v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, v2.x, v2.y, v2.z);
      upIdx.push(base, base + 1, base + 2);
    } else {
      const base = wallVerts.length / 3;
      wallVerts.push(v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, v2.x, v2.y, v2.z);
      wallIdx.push(base, base + 1, base + 2);
      if (doubleSidedWalls) {
        wallIdx.push(base, base + 2, base + 1);
      }
    }
  }

  return { upVerts, upIdx, wallVerts, wallIdx };
}

function addTriMeshCollider(RAPIER, world, body, vertsArr, idxArr, {
  groups, friction = 0.85, restitution = 0.02, flags, userData
}) {
  if (!vertsArr.length || !idxArr.length) return null;
  try {
    const desc = RAPIER.ColliderDesc.trimesh(new Float32Array(vertsArr), new Uint32Array(idxArr), flags)
      .setCollisionGroups(groups)
      .setSolverGroups(groups)
      .setFriction(friction)
      .setRestitution(restitution);
    const col = world.createCollider(desc, body);
    col.userData = userData;
    return col;
  } catch {
    return null;
  }
}

/**
 * Create static Rapier physics world and colliders from classified track descriptors.
 * Keeps visual GLBs strictly separate from physical colliders.
 */
export function buildTrackPhysicsWorld(RAPIER, trackData, trackId) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;
  world.numSolverIterations = 8;
  world.numInternalPgsIterations = 2;

  const staticBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const surfaceColliders = [];
  const wallColliders = [];
  const rb = trackData.roadBox;

  const drivableFlags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES;
  const barrierFlags = RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES | RAPIER.TriMeshFlags.DELETE_BAD_TOPOLOGY_TRIANGLES;

  // Batched terrain & barrier buckets keep collider count lean on large cities while preserving road/bridge identities
  const barrierBucket = { verts: [], idx: [] };
  const terrainBuckets = new Map();
  const pushBucket = (bucket, verts, idx) => {
    const base = bucket.verts.length / 3;
    for (let i = 0; i < verts.length; i++) bucket.verts.push(verts[i]);
    for (let i = 0; i < idx.length; i++) bucket.idx.push(idx[i] + base);
  };

  if (trackData.physicsSurfaces && trackData.physicsSurfaces.length) {
    for (const s of trackData.physicsSurfaces) {
      if (s.kind === 'road') {
        const surfDef = SURFACE_DEFS[s.surfaceType] || SURFACE_DEFS.dry_asphalt;
        const { upVerts, upIdx, wallVerts, wallIdx } = splitMeshTriangles(s.mesh, 0.36);
        if (upIdx.length) {
          const col = addTriMeshCollider(RAPIER, world, staticBody, upVerts, upIdx, {
            groups: GROUPS.ROAD,
            friction: surfDef.mu,
            restitution: 0.0,
            flags: drivableFlags,
            userData: {
              category: 'ROAD',
              surfaceType: s.surfaceType,
              surfaceDef: surfDef,
              isBridge: Boolean(s.isBridge),
              label: s.label
            }
          });
          if (col) surfaceColliders.push(col);
        }
        // Bridge parapets / curbs / bridge soffit undersides become BARRIER (chassis only, never wheel rays!)
        if (wallIdx.length) pushBucket(barrierBucket, wallVerts, wallIdx);
      } else if (s.kind === 'barrier') {
        const geo = s.mesh && s.mesh.geometry;
        const posAttr = geo && geo.attributes && geo.attributes.position;
        const idxAttr = geo && geo.index;
        const triCount = posAttr ? Math.floor((idxAttr ? idxAttr.count : posAttr.count) / 3) : 0;
        const box = s.box;
        const span = box ? Math.max(box.max.x - box.min.x, box.max.z - box.min.z) : 999;

        let createdCompact = false;
        if (!s.exactTriMesh && posAttr && triCount > 0 && triCount <= 24 && span <= 28) {
          // Compact single-structure building/pillar/wall -> oriented cuboid aligned with GLB world transform
          if (!geo.boundingBox) geo.computeBoundingBox();
          const lb = geo.boundingBox;
          const lCenter = new THREE.Vector3(), lSize = new THREE.Vector3();
          lb.getCenter(lCenter); lb.getSize(lSize);
          s.mesh.updateMatrixWorld(true);
          const wPos = new THREE.Vector3(), wQuat = new THREE.Quaternion(), wScale = new THREE.Vector3();
          s.mesh.matrixWorld.decompose(wPos, wQuat, wScale);
          const cWorld = lCenter.applyMatrix4(s.mesh.matrixWorld);
          const hx = Math.abs(lSize.x * wScale.x) * 0.5;
          const hy = Math.abs(lSize.y * wScale.y) * 0.5;
          const hz = Math.abs(lSize.z * wScale.z) * 0.5;
          if (hx > 0.08 && hy > 0.08 && hz > 0.08 && Number.isFinite(cWorld.x + cWorld.y + cWorld.z)) {
            try {
              const col = world.createCollider(
                RAPIER.ColliderDesc.cuboid(hx, hy, hz)
                  .setTranslation(cWorld.x, cWorld.y, cWorld.z)
                  .setRotation({ x: wQuat.x, y: wQuat.y, z: wQuat.z, w: wQuat.w })
                  .setCollisionGroups(GROUPS.BARRIER)
                  .setSolverGroups(GROUPS.BARRIER)
                  .setFriction(0.10)
                  .setRestitution(0.04),
                staticBody
              );
              col.userData = { category: 'BARRIER', surfaceType: 'concrete', surfaceDef: SURFACE_DEFS.concrete, isBridge: false, label: s.label || 'barrier_box' };
              wallColliders.push(col);
              createdCompact = true;
            } catch {}
          }
        }
        if (!createdCompact) {
          const { upVerts, upIdx, wallVerts, wallIdx } = splitMeshTriangles(s.mesh, 0.99, Boolean(s.doubleSidedBarrier));
          if (upIdx.length) pushBucket(barrierBucket, upVerts, upIdx);
          if (wallIdx.length) pushBucket(barrierBucket, wallVerts, wallIdx);
        }
      } else if (s.kind === 'terrain' && s.box) {
        // Only register terrain whose bounds are near the playable road corridor (exclude distant mountains/overhangs)
        if (rb && !rb.isEmpty()) {
          const pad = 42;
          if (s.box.max.x < rb.min.x - pad || s.box.min.x > rb.max.x + pad) continue;
          if (s.box.max.z < rb.min.z - pad || s.box.min.z > rb.max.z + pad) continue;
          if (s.box.min.y > rb.max.y + 8 || s.box.max.y < rb.min.y - 24) continue;
        }
        const { upVerts, upIdx, wallVerts, wallIdx } = splitMeshTriangles(s.mesh, 0.52);
        if (upIdx.length) {
          let tb = terrainBuckets.get(s.surfaceType);
          if (!tb) { tb = { verts: [], idx: [], surfaceType: s.surfaceType }; terrainBuckets.set(s.surfaceType, tb); }
          pushBucket(tb, upVerts, upIdx);
        }
        if (wallIdx.length) pushBucket(barrierBucket, wallVerts, wallIdx);
      }
    }
  } else if (trackData.explicitColliders) {
    for (const c of trackData.explicitColliders) {
      const surfDef = SURFACE_DEFS[c.surfaceType] || SURFACE_DEFS.dry_asphalt;
      const isRoad = c.kind !== 'barrier';
      const groups = c.kind === 'barrier' ? GROUPS.BARRIER : (c.kind === 'terrain' ? GROUPS.TERRAIN : GROUPS.ROAD);
      let desc = null;
      if (c.shape === 'cuboid') {
        desc = RAPIER.ColliderDesc.cuboid(c.hx, c.hy, c.hz)
          .setTranslation(c.x, c.y, c.z)
          .setCollisionGroups(groups)
          .setSolverGroups(groups)
          .setFriction(c.kind === 'barrier' ? 0.12 : surfDef.mu)
          .setRestitution(c.kind === 'barrier' ? 0.04 : 0.0);
        if (c.rot) desc.setRotation(c.rot);
      } else if (c.shape === 'trimesh') {
        desc = RAPIER.ColliderDesc.trimesh(c.vertices, c.indices, isRoad ? drivableFlags : barrierFlags)
          .setCollisionGroups(groups)
          .setSolverGroups(groups)
          .setFriction(c.kind === 'barrier' ? 0.12 : surfDef.mu)
          .setRestitution(0.0);
      }
      if (desc) {
        const col = world.createCollider(desc, staticBody);
        col.userData = {
          category: c.kind === 'barrier' ? 'BARRIER' : (c.kind === 'terrain' ? 'TERRAIN' : 'ROAD'),
          surfaceType: c.surfaceType || 'dry_asphalt',
          surfaceDef: surfDef,
          isBridge: Boolean(c.isBridge),
          label: c.label || c.surfaceType
        };
        if (c.kind === 'barrier') wallColliders.push(col);
        else surfaceColliders.push(col);
      }
    }
  }

  for (const [st, tb] of terrainBuckets.entries()) {
    const surfDef = SURFACE_DEFS[st] || SURFACE_DEFS.grass;
    // Chunk large terrain buckets cleanly
    const col = addTriMeshCollider(RAPIER, world, staticBody, tb.verts, tb.idx, {
      groups: GROUPS.TERRAIN,
      friction: surfDef.mu,
      restitution: 0.0,
      flags: drivableFlags,
      userData: { category: 'TERRAIN', surfaceType: st, surfaceDef: surfDef, isBridge: false, label: `terrain:${st}` }
    });
    if (col) surfaceColliders.push(col);
  }

  if (barrierBucket.idx.length) {
    const col = addTriMeshCollider(RAPIER, world, staticBody, barrierBucket.verts, barrierBucket.idx, {
      groups: GROUPS.BARRIER,
      friction: 0.10,
      restitution: 0.04,
      flags: barrierFlags,
      userData: { category: 'BARRIER', surfaceType: 'concrete', surfaceDef: SURFACE_DEFS.concrete, isBridge: false, label: `${trackId}:barriers` }
    });
    if (col) wallColliders.push(col);
  }

  // Outer perimeter containment walls along roadBounds
  if (trackData.roadBounds) {
    const b = trackData.roadBounds;
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    const hw = Math.max(20, (b.maxX - b.minX) * 0.5);
    const hd = Math.max(20, (b.maxZ - b.minZ) * 0.5);
    const midY = rb && !rb.isEmpty() ? ((rb.min.y + rb.max.y) * 0.5) : 0;
    const hh = 260;
    const walls = [
      [cx, midY, b.minZ - 2, hw + 6, hh, 2],
      [cx, midY, b.maxZ + 2, hw + 6, hh, 2],
      [b.minX - 2, midY, cz, 2, hh, hd + 6],
      [b.maxX + 2, midY, cz, 2, hh, hd + 6]
    ];
    for (const [wx, wy, wz, hx, hy, hz] of walls) {
      const col = world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(wx, wy, wz)
          .setCollisionGroups(GROUPS.BARRIER)
          .setSolverGroups(GROUPS.BARRIER)
          .setFriction(0.08)
          .setRestitution(0.04),
        staticBody
      );
      col.userData = { category: 'BARRIER', surfaceType: 'concrete', surfaceDef: SURFACE_DEFS.concrete, label: 'perimeter_wall' };
      wallColliders.push(col);
    }
  }

  return {
    RAPIER,
    world,
    staticBody,
    surfaceColliders,
    wallColliders,
    createPeerCollider(carId, x, y, z, q) {
      try {
        const spec = VEHICLE_CONFIGS[carId] || VEHICLE_CONFIGS.bmw;
        const gc = spec.glb || VEHICLE_CONFIGS.bmw.glb;
        const [hx, hy, hz] = gc.halfExtents || [0.95, 0.32, 2.2];
        const settledLen = (gc.restLength || 0.34) - 0.045;
        const offsetY = -((gc.hardPointY || -0.02) - settledLen - (gc.radiusF || 0.34)) + (gc.chassisColliderYOffset || 0);
        const body = world.createRigidBody(
          RAPIER.RigidBodyDesc.kinematicPositionBased()
            .setTranslation(x, y + offsetY, z)
            .setRotation(q ? { x: q.x, y: q.y, z: q.z, w: q.w } : { x: 0, y: 0, z: 0, w: 1 })
        );
        const col = world.createCollider(
          RAPIER.ColliderDesc.cuboid(hx, hy, hz)
            .setCollisionGroups(makeInteractionGroups(COLLISION_CAT.OTHER, COLLISION_CAT.CHASSIS))
            .setSolverGroups(makeInteractionGroups(COLLISION_CAT.OTHER, COLLISION_CAT.CHASSIS))
            .setFriction(0.15)
            .setRestitution(0.18),
          body
        );
        col.userData = { category: 'OTHER', carId };
        return { body, col, offsetY };
      } catch {
        return null;
      }
    },
    removePeerCollider(peerPhys) {
      if (!peerPhys || !peerPhys.body) return;
      try { world.removeRigidBody(peerPhys.body); } catch {}
    },
    free() {
      try { world.free(); } catch {}
    }
  };
}

/**
 * Dedicated Physics Acceptance Test Course:
 * Contains flat road, two vertically stacked bridges (y=0 lower, y=4.6 upper + access ramps),
 * segmented bridge seam joins, jump ramp + landing pad, bumpy washboard, banked turn, and
 * labeled multi-surface pads (dry_asphalt, wet_asphalt, concrete, gravel, dirt, grass).
 */
export function buildTestCourseScene(scene) {
  const explicitColliders = [];
  const checkpoints = [
    { x: 0,   y: 0.2, z: 80,  isFinish: false },  // Under upper bridge on lower deck!
    { x: 0,   y: 0.2, z: 195, isFinish: false },  // Landing pad after ramp
    { x: 0,   y: 2.5, z: 300, isFinish: false },  // Mountain slope & bumps
    { x: 24,  y: 4.8, z: 80,  isFinish: false },  // Upper bridge approach / deck test
    { x: 0,   y: 0.2, z: 5,   isFinish: true }
  ];

  const makeMat = (hex, rough = 0.85) => new THREE.MeshStandardMaterial({ color: hex, roughness: rough, metalness: 0.08 });
  const addSlab = ({ x, y, z, w, h, d, color, surfaceType = 'dry_asphalt', kind = 'road', isBridge = false, rotX = 0, rotZ = 0, label }) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geo, makeMat(color, surfaceType === 'wet_asphalt' ? 0.25 : 0.86));
    mesh.position.set(x, y - h * 0.5, z);
    mesh.rotation.set(rotX, 0, rotZ);
    mesh.receiveShadow = true;
    mesh.castShadow = isBridge;
    scene.add(mesh);

    const q = new THREE.Quaternion().setFromEuler(mesh.rotation);
    // Offset top surface cleanly at y when flat; rotated center stays at mesh.position
    explicitColliders.push({
      shape: 'cuboid',
      kind,
      surfaceType,
      isBridge,
      label: label || surfaceType,
      x: mesh.position.x,
      y: mesh.position.y,
      z: mesh.position.z,
      hx: w * 0.5,
      hy: h * 0.5,
      hz: d * 0.5,
      rot: { x: q.x, y: q.y, z: q.z, w: q.w }
    });
  };

  // Wide grass ground sheet underneath entire test range (y = -0.05)
  addSlab({ x: 0, y: -0.05, z: 140, w: 320, h: 1.0, d: 480, color: 0x2d5a27, surfaceType: 'grass', kind: 'terrain', label: 'ground_grass' });

  // 1. Flat dry asphalt start section (z = -35..40)
  addSlab({ x: 0, y: 0, z: 2.5, w: 24, h: 0.4, d: 75, color: 0x334155, surfaceType: 'dry_asphalt', label: 'flat_asphalt' });

  // 2A. LOWER BRIDGE passing DIRECTLY underneath upper bridge (z = 40..120, y = 0)
  addSlab({ x: 0, y: 0, z: 80, w: 22, h: 0.4, d: 80, color: 0x475569, surfaceType: 'concrete', isBridge: true, label: 'lower_bridge_underpass' });

  // 2B. UPPER BRIDGE stacked directly above lower bridge (z = 46..114, y = 4.6m) + side access ramps
  addSlab({ x: 0, y: 4.6, z: 80, w: 14, h: 0.45, d: 68, color: 0x94a3b8, surfaceType: 'bridge', isBridge: true, label: 'upper_bridge_deck' });
  // Ramp up onto upper bridge (west side lane x = 22, climbing z = 10..46 up to y = 4.6)
  const rampLen = 38, rampAng = Math.asin(4.6 / rampLen);
  addSlab({ x: 18, y: 2.3, z: 28, w: 10, h: 0.4, d: rampLen, color: 0x64748b, surfaceType: 'concrete', isBridge: true, rotX: -rampAng, label: 'upper_bridge_ramp_south' });
  addSlab({ x: 18, y: 4.6, z: 80, w: 10, h: 0.4, d: 68, color: 0x7c8aa0, surfaceType: 'bridge', isBridge: true, label: 'upper_bridge_east_deck' });
  addSlab({ x: 9, y: 4.6, z: 80, w: 10, h: 0.4, d: 68, color: 0x7c8aa0, surfaceType: 'bridge', isBridge: true, label: 'upper_bridge_join_deck' });

  // Bridge support pillars (BARRIER only) flanking lower road
  for (const pz of [52, 80, 108]) {
    addSlab({ x: -11.5, y: 4.6, z: pz, w: 1.4, h: 4.6, d: 1.4, color: 0xcbd5e1, kind: 'barrier', label: 'bridge_pillar' });
    addSlab({ x: 11.5,  y: 4.6, z: pz, w: 1.4, h: 4.6, d: 1.4, color: 0xcbd5e1, kind: 'barrier', label: 'bridge_pillar' });
  }

  // 3. Bridge Join Seam Test (4 consecutive 10m segments at z = 120..160)
  for (let s = 0; s < 4; s++) {
    addSlab({ x: 0, y: 0, z: 125 + s * 10, w: 22, h: 0.4, d: 10, color: s % 2 ? 0x3b495e : 0x475569, surfaceType: 'bridge', isBridge: true, label: `bridge_join_${s}` });
  }

  // 4. Jump Ramp & Landing Pad (ramp z = 160..178 rising to y = 4.2m -> gap -> landing z = 192..245)
  addSlab({ x: 0, y: 2.1, z: 169, w: 18, h: 0.45, d: 19, color: 0xf59e0b, surfaceType: 'ramp', rotX: -0.225, label: 'launch_ramp_14deg' });
  addSlab({ x: 0, y: 0, z: 218.5, w: 24, h: 0.4, d: 53, color: 0x334155, surfaceType: 'dry_asphalt', label: 'landing_pad' });

  // 5. Mountain Slope + Bumpy Washboard + Banked Turn (tri-mesh slab at z = 245..330)
  {
    const segsZ = 42, segsX = 10, W = 26, L = 85;
    const verts = [], indices = [];
    for (let iz = 0; iz <= segsZ; iz++) {
      const fz = iz / segsZ;
      const z = 245 + fz * L;
      const hillY = Math.sin(fz * Math.PI) * 5.2;
      const bumpY = (fz > 0.25 && fz < 0.78) ? Math.sin(fz * 34) * 0.14 : 0;
      for (let ix = 0; ix <= segsX; ix++) {
        const fx = ix / segsX - 0.5;
        const x = fx * W;
        const bankY = fx * 2.2 * Math.sin(fz * Math.PI); // banked roll across slope
        verts.push(x, hillY + bumpY + bankY, z);
      }
    }
    for (let iz = 0; iz < segsZ; iz++) {
      for (let ix = 0; ix < segsX; ix++) {
        const a = iz * (segsX + 1) + ix;
        const b = a + 1;
        const c = a + (segsX + 1);
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, makeMat(0x475569, 0.85));
    m.receiveShadow = true;
    scene.add(m);
    explicitColliders.push({
      shape: 'trimesh',
      kind: 'road',
      surfaceType: 'dry_asphalt',
      label: 'slope_bumps_bank_mesh',
      vertices: new Float32Array(verts),
      indices: new Uint32Array(indices)
    });
  }

  // 6. Multi-surface side skid pads (x = -38..-16, z = 0..100)
  addSlab({ x: -27, y: 0.01, z: 10, w: 18, h: 0.3, d: 24, color: 0x1e293b, surfaceType: 'wet_asphalt', label: 'pad_wet_asphalt' });
  addSlab({ x: -27, y: 0.01, z: 36, w: 18, h: 0.3, d: 24, color: 0x927c5e, surfaceType: 'gravel',      label: 'pad_gravel' });
  addSlab({ x: -27, y: 0.01, z: 62, w: 18, h: 0.3, d: 24, color: 0x714c2c, surfaceType: 'dirt',        label: 'pad_dirt' });
  addSlab({ x: -27, y: 0.01, z: 88, w: 18, h: 0.3, d: 24, color: 0xdbeafe, surfaceType: 'snow',        label: 'pad_snow' });

  // Outer test course guardrail barriers
  addSlab({ x: -55, y: 2.0, z: 140, w: 1.5, h: 4.0, d: 440, color: 0xdc2626, kind: 'barrier', label: 'west_guardrail' });
  addSlab({ x: 55,  y: 2.0, z: 140, w: 1.5, h: 4.0, d: 440, color: 0xdc2626, kind: 'barrier', label: 'east_guardrail' });

  // Clean procedural top-down minimap
  let minimapCanvas = null;
  if (typeof document !== 'undefined') {
    minimapCanvas = document.createElement('canvas');
    minimapCanvas.width = 256; minimapCanvas.height = 256;
    const mc = minimapCanvas.getContext('2d');
    mc.fillStyle = '#0f172a'; mc.fillRect(0, 0, 256, 256);
    mc.fillStyle = '#64748b'; mc.fillRect(114, 14, 28, 224);
    mc.fillStyle = '#facc15'; mc.fillRect(116, 70, 24, 34); // stacked bridge marker
    mc.fillStyle = '#38bdf8'; mc.fillRect(76, 160, 24, 56);  // multi-surface pads
  }

  return {
    def: {
      name: 'Physics Test Course',
      hasCheckpoints: true,
      mode: 'route',
      guideDots: false,
      sky: 0x7dd3fc,
      fog: 0xbae6fd,
      fogD: 0.0003,
      sunInt: 2.35,
      weatherLabel: 'Stacked Bridge & Skid Test',
      goalText: 'Drive under & over stacked bridges, ramps, bumps & surfaces!'
    },
    spawn: { x: 0, y: 0.0, z: -12, yaw: 0 },
    minSafeY: -25,
    checkpoints,
    randomPool: [],
    routePoints: [
      { x: 0, y: 0, z: -12 }, { x: 0, y: 0, z: 80 }, { x: 0, y: 0, z: 195 }, { x: 0, y: 3, z: 295 }
    ],
    roadPoints: [],
    minimapCanvas,
    bounds: { cx: 0, cz: 140, span: 440 },
    roadBounds: { minX: -145, maxX: 145, minZ: -80, maxZ: 365 },
    explicitColliders
  };
}

/**
 * Short localized downward ray used ONLY at explicit spawn / track recovery (never per-frame)
 * to query the exact local road surface directly below the spawn coordinate.
 */
export function probeSpawnSurfaceY(physicsWorldObj, x, yHint, z) {
  if (!physicsWorldObj || !physicsWorldObj.world) return yHint;
  const { RAPIER, world } = physicsWorldObj;
  const origin = { x, y: (yHint || 0) + 1.6, z };
  const ray = new RAPIER.Ray(origin, { x: 0, y: -1, z: 0 });
  const hit = world.castRay(
    ray,
    4.5,
    false,
    RAPIER.QueryFilterFlags.EXCLUDE_SENSORS | RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC,
    GROUPS.WHEEL_QUERY
  );
  if (hit && Number.isFinite(hit.timeOfImpact)) {
    return origin.y - hit.timeOfImpact;
  }
  return yHint;
}

/**
 * Create a single authoritative Rapier Dynamic RigidBody + DynamicRayCastVehicleController +
 * Simcade Drivetrain/Tyre/Suspension simulation for a car config.
 */
export function createRapierVehicle(physicsWorldObj, carId, spawnPose, opts = {}) {
  const { RAPIER, world } = physicsWorldObj;
  const baseSpec = VEHICLE_CONFIGS[carId] || VEHICLE_CONFIGS.bmw;
  const botDiff = opts.aiBotTuning === 'tryhard' ? 'tryhard' : (opts.aiBotTuning ? 'normal' : null);
  const spec = botDiff ? (() => {
    const isTH = botDiff === 'tryhard';
    const massMult = isTH ? 0.78 : 0.86;
    const torqueMult = isTH ? 1.34 : 1.22;
    const gripMult = isTH ? 1.28 : 1.18;
    const latMult = isTH ? 1.35 : 1.24;
    return {
      ...baseSpec,
      mass: Math.round(baseSpec.mass * massMult),
      inertia: baseSpec.inertia.map((v) => +(v * massMult).toFixed(1)),
      comOffset: [baseSpec.comOffset[0], baseSpec.comOffset[1] - (isTH ? 0.05 : 0.04), baseSpec.comOffset[2]],
      topSpeedKmh: Math.round(baseSpec.topSpeedKmh * (isTH ? 1.08 : 1.12)),
      nitroTorqueMult: isTH ? 1.68 : 1.56,
      drivetrain: {
        ...baseSpec.drivetrain,
        shiftTime: Math.max(0.02, baseSpec.drivetrain.shiftTime * (isTH ? 0.55 : 0.7)),
        efficiency: Math.min(0.97, baseSpec.drivetrain.efficiency + (isTH ? 0.04 : 0.03)),
        torqueCurve: baseSpec.drivetrain.torqueCurve.map(([r, t]) => [r, Math.round(t * torqueMult)])
      },
      tyres: {
        ...baseSpec.tyres,
        muPeak: +(baseSpec.tyres.muPeak * gripMult).toFixed(3),
        latGrip: +(baseSpec.tyres.latGrip * latMult).toFixed(3),
        brakeTorque: Math.round(baseSpec.tyres.brakeTorque * (isTH ? 1.35 : 1.22)),
        downforceClA: +(baseSpec.tyres.downforceClA * (isTH ? 1.65 : 1.45)).toFixed(3),
        highSpeedSteerScale: Math.min(0.62, baseSpec.tyres.highSpeedSteerScale + (isTH ? 0.10 : 0.08))
      }
    };
  })() : baseSpec;
  const gc = spec.glb;
  const upg = Object.assign({ engine: 2, turbo: 2, tires: 2 }, botDiff ? { engine: 3, turbo: 3, tires: 3 } : (opts.upgrades || {}));
  const tuneScale = Math.max(1, Math.min(3, Math.round(upg.turbo || 2)));

  // Settled chassis pose above spawn surface: chassis origin at rideHeight so tires kiss surface
  const settledSagEst = 0.045;
  const settledLen = gc.restLength - settledSagEst;
  const visualOffsetY = gc.hardPointY - settledLen - gc.radiusF; // world_tire_bottom = chassisY + visualOffsetY
  const restRideHeight = -visualOffsetY; // ~0.64m

  const spawnYaw = spawnPose.yaw || 0;
  const qSpawn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spawnYaw);

  // Authoritative chassis RigidBody
  const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(spawnPose.x, (spawnPose.y || 0) + restRideHeight + 0.04, spawnPose.z)
    .setRotation({ x: qSpawn.x, y: qSpawn.y, z: qSpawn.z, w: qSpawn.w })
    .setLinearDamping(0.0)
    .setAngularDamping(0.04)
    .setCcdEnabled(true)
    .setCanSleep(false);

  const chassis = world.createRigidBody(bodyDesc);
  const [hx, hy, hz] = gc.halfExtents;
  const [ix, iy, iz] = spec.inertia;
  const [cx, cy, cz] = spec.comOffset;

  const chassisCollider = world.createCollider(
    RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(0, gc.chassisColliderYOffset, 0)
      .setMassProperties(spec.mass, { x: cx, y: cy, z: cz }, { x: ix, y: iy, z: iz }, { x: 0, y: 0, z: 0, w: 1 })
      .setCollisionGroups(GROUPS.CHASSIS)
      .setSolverGroups(GROUPS.CHASSIS)
      .setFriction(0.12)
      .setRestitution(0.04),
    chassis
  );
  chassisCollider.userData = { category: 'CHASSIS', carId };

  const veh = world.createVehicleController(chassis);
  veh.indexUpAxis = 1;           // +Y up
  veh.setIndexForwardAxis = 2;   // +Z forward (Rapier 0.21 exact setter!)

  const downDir = { x: 0, y: -1, z: 0 };
  const axleDir = { x: -1, y: 0, z: 0 };
  const wheelDefs = [
    { x:  gc.halfTrackF, y: gc.hardPointY, z: gc.frontZ, r: gc.radiusF, front: true,  left: true  }, // 0 FL
    { x: -gc.halfTrackF, y: gc.hardPointY, z: gc.frontZ, r: gc.radiusF, front: true,  left: false }, // 1 FR
    { x:  gc.halfTrackR, y: gc.hardPointY, z: gc.rearZ,  r: gc.radiusR, front: false, left: true  }, // 2 RL
    { x: -gc.halfTrackR, y: gc.hardPointY, z: gc.rearZ,  r: gc.radiusR, front: false, left: false }  // 3 RR
  ];

  const maxSuspForce = Math.max(18000, spec.mass * 9.81 * 3.0);
  wheelDefs.forEach((wd, i) => {
    veh.addWheel({ x: wd.x, y: wd.y, z: wd.z }, downDir, axleDir, gc.restLength, wd.r);
    veh.setWheelSuspensionStiffness(i, gc.stiffness);
    veh.setWheelSuspensionCompression(i, gc.compression);
    veh.setWheelSuspensionRelaxation(i, gc.relaxation);
    veh.setWheelMaxSuspensionTravel(i, gc.maxTravel);
    veh.setWheelMaxSuspensionForce(i, maxSuspForce);
    veh.setWheelFrictionSlip(i, spec.tyres.muPeak * 1.4);
    veh.setWheelSideFrictionStiffness(i, spec.tyres.latGrip);
  });

  // Step once at spawn so wheel contact points / suspension length initialize cleanly
  veh.updateVehicle(FIXED_DT, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS | RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC, GROUPS.WHEEL_QUERY);

  const state = {
    carId,
    spec,
    chassis,
    chassisCollider,
    veh,
    visualOffsetY,
    restRideHeight,
    gear: opts.transmission === 'manual' ? 0 : 1,
    rpm: spec.drivetrain.idleRpm,
    revLimiterActive: false,
    limiterPhase: 0,
    shiftTimer: 0,
    steerCurrent: 0,
    throttleCurrent: 0,
    handbrakeGrace: 0,
    slipAngleDeg: 0,
    isDrifting: false,
    driftedAngle: 0,
    groundedCount: 4,
    surfaceType: 'dry_asphalt',
    speedMs: 0,
    speedKmh: 0,
    wheelspinRatio: 0,
    tuneLevel: tuneScale,
    awdDriftMode: Boolean(opts.awdDriftMode),
    prevPos: new THREE.Vector3(chassis.translation().x, chassis.translation().y, chassis.translation().z),
    prevQuat: new THREE.Quaternion(chassis.rotation().x, chassis.rotation().y, chassis.rotation().z, chassis.rotation().w),
    currPos: new THREE.Vector3(chassis.translation().x, chassis.translation().y, chassis.translation().z),
    currQuat: new THREE.Quaternion(chassis.rotation().x, chassis.rotation().y, chassis.rotation().z, chassis.rotation().w),
    wheelDebug: wheelDefs.map((wd, i) => ({
      index: i,
      front: wd.front,
      inContact: false,
      hardPoint: { x: 0, y: 0, z: 0 },
      contactPoint: { x: 0, y: 0, z: 0 },
      contactNormal: { x: 0, y: 1, z: 0 },
      suspLength: gc.restLength,
      suspComp: 0,
      suspForce: 0,
      colliderHandle: null,
      surfaceId: 'air',
      isBridge: false
    }))
  };

  const _vFwd = new THREE.Vector3();
  const _vLeft = new THREE.Vector3();
  const _vUp = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _vLin = new THREE.Vector3();

  // Clean separation of addForce/addTorque -> veh.updateVehicle -> world.step()
  function stepPhysicsSubstep(dt, inputs = {}, debugLogFn = null) {
    state.prevPos.copy(state.currPos);
    state.prevQuat.copy(state.currQuat);

    const mode = DRIVING_MODES[inputs.drivingMode] || DRIVING_MODES.normal;
    const throttleIn = Math.max(0, Math.min(1, inputs.throttle || 0));
    const tRate = throttleIn > state.throttleCurrent ? (mode.throttleRiseRate || 10) : 18.0;
    state.throttleCurrent += (throttleIn - state.throttleCurrent) * Math.min(1, dt * tRate);
    const throttle = state.throttleCurrent;
    const brakeIn = Math.max(0, Math.min(1, inputs.brake || 0));
    const steerIn = Math.max(-1, Math.min(1, inputs.steer || 0));
    const handbrake = Boolean(inputs.handbrake);
    if (handbrake) state.handbrakeGrace = 0.65;
    else if (state.handbrakeGrace > 0) state.handbrakeGrace = Math.max(0, state.handbrakeGrace - dt);
    const nitro = Boolean(inputs.nitro);
    const manualGearReq = inputs.manualShift || 0;

    const rot = chassis.rotation();
    _q.set(rot.x, rot.y, rot.z, rot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_q).normalize();
    _vLeft.set(1, 0, 0).applyQuaternion(_q).normalize();
    _vUp.set(0, 1, 0).applyQuaternion(_q).normalize();

    const lin = chassis.linvel();
    _vLin.set(lin.x, lin.y, lin.z);
    const vFwd = _vLin.dot(_vFwd);
    const vLat = _vLin.dot(_vLeft);
    const vMag = _vLin.length();
    state.speedMs = vFwd;
    state.speedKmh = Math.abs(vFwd) * 3.6;

    const slipRad = vMag > 2.2 ? Math.atan2(vLat, Math.max(1.2, Math.abs(vFwd))) : 0;
    state.slipAngleDeg = THREE.MathUtils.radToDeg(slipRad);

    // Smooth speed-sensitive steering curve (sharp at low speed, predictable at mid, calm at high speed)
    const spdNorm = Math.min(1, vMag / 72);
    const spdCurve = spdNorm * spdNorm * (3 - 2 * spdNorm) * 0.45 + Math.pow(spdNorm, 0.72) * 0.55;
    const hsScale = Math.min(0.56, spec.tyres.highSpeedSteerScale + 0.05);
    const lockMax = spec.tyres.maxSteerRad * THREE.MathUtils.lerp(1.0, hsScale, spdCurve);
    const rate = Math.abs(steerIn) > Math.abs(state.steerCurrent) ? mode.steerRiseRate : mode.steerReturnRate;
    state.steerCurrent += (steerIn - state.steerCurrent) * Math.min(1, dt * rate);

    const sCur = state.steerCurrent;
    const curvedSteer = Math.sign(sCur) * (Math.abs(sCur) * 0.70 + Math.pow(Math.abs(sCur), 1.45) * 0.30);
    let steerCmd = curvedSteer * lockMax;

    // Subtle countersteer assist (same sign as slipRad turns nose toward velocity to catch unwanted spins)
    const absSlipDeg = Math.abs(state.slipAngleDeg);
    const csStart = mode.countersteerStartDeg ?? 11.5;
    if (mode.countersteerAssist > 0 && absSlipDeg > csStart && vFwd > 6) {
      const slideAlpha = Math.min(1, (absSlipDeg - csStart) / 22);
      const maxCounterLock = Math.max(lockMax, spec.tyres.maxSteerRad * 0.85);
      const targetCounter = THREE.MathUtils.clamp(slipRad * 0.85, -maxCounterLock, maxCounterLock);
      const assistWeight = mode.countersteerAssist * slideAlpha * (handbrake ? 0.35 : 0.70);
      steerCmd = THREE.MathUtils.clamp(steerCmd + (targetCounter - steerCmd) * assistWeight, -maxCounterLock, maxCounterLock);
    }
    veh.setWheelSteering(0, steerCmd);
    veh.setWheelSteering(1, steerCmd);

    // Gearbox & RPM (supports 'auto' default and 'manual' E/Q shifting with Neutral N)
    const drv = spec.drivetrain;
    const isManual = inputs.transmission === 'manual';
    if (state.shiftTimer > 0) state.shiftTimer = Math.max(0, state.shiftTimer - dt);

    const avgRadius = (gc.radiusF + gc.radiusR) * 0.5;
    const wheelRps = Math.abs(vFwd) / Math.max(0.15, avgRadius * 2 * Math.PI);
    let isReversing = false;
    if (isManual) {
      if (manualGearReq !== 0) {
        let nextG = state.gear;
        if (manualGearReq > 0) {
          nextG = Math.min(drv.gearCount, state.gear + 1);
        } else {
          // Shift down: allow 1 -> 0 (N) anytime, allow 0 -> -1 (R) only when nearly stopped/slow
          if (state.gear <= 0) {
            if (vFwd < 4.5) nextG = -1;
          } else {
            nextG = state.gear - 1;
          }
        }
        if (nextG !== state.gear) {
          if (nextG >= 1 && state.gear >= 1 && manualGearReq < 0) {
            const nextRatio = drv.ratios[nextG - 1];
            const nextMechRpm = wheelRps * 60 * nextRatio * drv.finalDrive;
            // Prevent invalid downshifts that would catastrophically over-rev the engine
            if (nextMechRpm <= drv.redlineRpm * 1.06) {
              state.gear = nextG;
              state.shiftTimer = drv.shiftTime;
            }
          } else {
            state.gear = nextG;
            state.shiftTimer = drv.shiftTime * (nextG === 0 ? 0.35 : 1.0);
          }
        }
      }
      isReversing = state.gear === -1;
    } else {
      isReversing = brakeIn > 0.15 && vFwd < 1.2;
      if (isReversing) {
        state.gear = -1;
      } else {
        if (state.gear < 1) state.gear = 1;
        const curRatio = drv.ratios[state.gear - 1];
        const curWheelRpm = wheelRps * 60 * curRatio * drv.finalDrive;
        if (state.gear < drv.gearCount && curWheelRpm > drv.redlineRpm * 0.92 && throttle > 0.15 && state.shiftTimer <= 0) {
          state.gear++;
          state.shiftTimer = drv.shiftTime;
        } else if (state.gear > 1) {
          const lowerRatio = drv.ratios[state.gear - 2];
          const lowerRpm = wheelRps * 60 * lowerRatio * drv.finalDrive;
          if ((curWheelRpm < drv.redlineRpm * 0.42 && lowerRpm < drv.redlineRpm * 0.78) || (throttle > 0.85 && lowerRpm < drv.redlineRpm * 0.76)) {
            state.gear--;
            state.shiftTimer = drv.shiftTime * 0.65;
          }
        }
      }
    }

    const isNeutralGear = state.gear === 0;
    const activeRatio = isNeutralGear ? 0 : (isReversing ? drv.reverseRatio : drv.ratios[Math.max(0, state.gear - 1)]);
    const mechRpm = isNeutralGear ? drv.idleRpm : (wheelRps * 60 * Math.abs(activeRatio) * drv.finalDrive);
    const activeThrottle = (isReversing && !isManual) ? brakeIn : throttle;
    let rawTargetRpm;
    if (isNeutralGear) {
      rawTargetRpm = throttle > 0.04
        ? (drv.idleRpm + (drv.redlineRpm - drv.idleRpm) * Math.pow(throttle, 0.72))
        : drv.idleRpm;
    } else {
      const isNeutralIdle = vMag < 0.55 && throttle < 0.05 && brakeIn < 0.08 && !isReversing;
      const launchSlipRpm = (activeThrottle > 0.08 && !isNeutralIdle)
        ? THREE.MathUtils.lerp(drv.idleRpm + (drv.redlineRpm - drv.idleRpm) * 0.36 * activeThrottle, mechRpm, Math.min(1, vMag / 8.5))
        : drv.idleRpm;
      const wheelspinFlare = (throttle > 0.15 && state.groundedCount > 0)
        ? Math.min(1350, (state.wheelspinRatio || 0) * 1450 * throttle)
        : 0;
      rawTargetRpm = isNeutralIdle
        ? drv.idleRpm
        : Math.max(drv.idleRpm, Math.max(mechRpm, launchSlipRpm) + wheelspinFlare);
    }

    // Rev limiter & rapid redline bounce ("rata-tata-tata") at engine max RPM
    const hasIceLimiter = !spec.id.includes('cybertruck') && drv.redlineRpm > 0;
    const hitLimiter = hasIceLimiter && activeThrottle > 0.18 && state.shiftTimer <= 0 &&
      (state.rpm >= drv.redlineRpm * 0.968 || (state.revLimiterActive && rawTargetRpm >= drv.redlineRpm * 0.93));
    state.revLimiterActive = Boolean(hitLimiter);
    let targetRpm = Math.min(drv.redlineRpm, rawTargetRpm);
    if (state.revLimiterActive) {
      state.limiterPhase = (state.limiterPhase + dt * 13.5) % 1;
      targetRpm = state.limiterPhase < 0.45 ? drv.redlineRpm : (drv.redlineRpm * 0.935);
    } else {
      state.limiterPhase = 0;
    }

    const rpmLerpRate = isNeutralGear
      ? (targetRpm > state.rpm ? (state.revLimiterActive ? 28 : 10.5) : (state.revLimiterActive ? 24 : 4.2))
      : (state.shiftTimer > 0 ? 22 : (targetRpm > state.rpm ? (state.revLimiterActive ? 26 : 16) : (state.revLimiterActive ? 22 : 11)));
    state.rpm = Math.min(drv.redlineRpm, Math.max(drv.idleRpm, state.rpm + (targetRpm - state.rpm) * Math.min(1, dt * rpmLerpRate)));

    const tuneBoost = spec.id === 'nano'
      ? (1 + (state.tuneLevel - 1) * 0.03)
      : (spec.id === 'supra' || spec.id === 'skyline')
        ? (1 + (state.tuneLevel - 1) * 0.085)
        : (1 + (state.tuneLevel - 1) * 0.05);
    const nitroTorqueMult = spec.nitroTorqueMult ?? (spec.id === 'nano' ? 1.24 : 1.50);
    const nitroBoost = (nitro && !isNeutralGear) ? nitroTorqueMult : 1.0;

    const torqueNm = (state.shiftTimer > 0 || isNeutralGear) ? 0 : evalTorqueCurve(drv.torqueCurve, state.rpm) * tuneBoost * nitroBoost;
    const wheelForceTotal = isNeutralGear ? 0 : ((torqueNm * Math.abs(activeRatio) * drv.finalDrive * drv.efficiency) / avgRadius);

    const targetTopMs = (spec.topSpeedKmh / 3.6) * (1 + (state.tuneLevel - 1) * 0.02) * (nitro ? 1.12 : 1.0);
    const gearRevRatio = mechRpm / Math.max(1000, drv.redlineRpm);
    const gearLimiterCut = gearRevRatio > 0.97 ? Math.max(0, 1 - (gearRevRatio - 0.97) / 0.05) : 1.0;
    const speedLimiterCut = !isReversing && vFwd > targetTopMs ? Math.max(0, 1 - (vFwd - targetTopMs) / 3.5) : 1.0;
    const revLimiterCut = Math.min(gearLimiterCut, speedLimiterCut);
    const coastDragForce = (!isReversing && !isNeutralGear && throttle < 0.05 && vFwd > 2.5)
      ? -(0.035 * spec.mass + 95 * Math.abs(activeRatio))
      : 0;

    // Ground contact + surface detection from previous step's wheel raycasts
    let grounded = 0;
    let dominantSurface = state.surfaceType;
    const fz = [0, 0, 0, 0];
    const surfs = [SURFACE_DEFS.dry_asphalt, SURFACE_DEFS.dry_asphalt, SURFACE_DEFS.dry_asphalt, SURFACE_DEFS.dry_asphalt];
    for (let i = 0; i < 4; i++) {
      const hit = veh.wheelIsInContact(i);
      const col = hit ? veh.wheelGroundObject(i) : null;
      const surfDef = (col && col.userData && col.userData.surfaceDef) ? col.userData.surfaceDef : SURFACE_DEFS.dry_asphalt;
      surfs[i] = surfDef;
      if (hit) {
        grounded++;
        dominantSurface = surfDef.id;
        const wf = veh.wheelSuspensionForce(i);
        fz[i] = (wf && wf > 10) ? wf : (spec.mass * 9.81 * 0.25);
      }
    }
    state.groundedCount = grounded;
    state.surfaceType = dominantSurface;

    let frontDriveShare = drv.layout === 'AWD' ? (state.awdDriftMode ? 0.14 : drv.frontBias) : 0.0;
    if (handbrake && drv.layout === 'AWD') frontDriveShare *= 0.25;
    const rearDriveShare = 1.0 - frontDriveShare;

    const splitAxleTorque = (totalAxleF, fzL, fzR, lockRatio) => {
      const totLoad = fzL + fzR;
      if (totLoad < 1) return [totalAxleF * 0.5, totalAxleF * 0.5];
      const openMin = Math.min(fzL, fzR) / totLoad;
      const openShareL = fzL > fzR ? (1 - openMin) : openMin;
      const proportionalL = fzL / totLoad;
      const lsdShareL = THREE.MathUtils.lerp(openShareL, proportionalL, lockRatio);
      return [totalAxleF * (0.5 + (lsdShareL - 0.5) * lockRatio), totalAxleF * (0.5 + (0.5 - lsdShareL) * lockRatio)];
    };

    const netThrottleForce = isNeutralGear
      ? 0
      : (isReversing
          ? (isManual ? -wheelForceTotal * throttle * revLimiterCut : -wheelForceTotal * brakeIn)
          : (wheelForceTotal * throttle * revLimiterCut + coastDragForce));
    const [driveFL, driveFR] = splitAxleTorque(netThrottleForce * frontDriveShare, fz[0], fz[1], 0.45);
    const [driveRL, driveRR] = splitAxleTorque(netThrottleForce * rearDriveShare, fz[2], fz[3], drv.lsdLockPower);
    const reqDrive = [driveFL, driveFR, driveRL, driveRR];

    const brakeActive = (isManual ? true : !isReversing) && brakeIn > 0.04;
    const maxBrakeForce = spec.tyres.brakeTorque / avgRadius;
    const brakeBiasF = spec.tyres.brakeBiasFront;
    const reqBrake = [
      brakeActive ? maxBrakeForce * brakeIn * brakeBiasF * 0.5 : 0,
      brakeActive ? maxBrakeForce * brakeIn * brakeBiasF * 0.5 : 0,
      (brakeActive ? maxBrakeForce * brakeIn * (1 - brakeBiasF) * 0.5 : 0) + (handbrake ? maxBrakeForce * 0.55 : 0),
      (brakeActive ? maxBrakeForce * brakeIn * (1 - brakeBiasF) * 0.5 : 0) + (handbrake ? maxBrakeForce * 0.55 : 0)
    ];

    const absSlipDegAbs = Math.abs(state.slipAngleDeg);
    const driftBiasBoost = spec.tyres.driftBias > 0.85 ? 2.5 : 0;
    const baseDriftEntry = Math.max(5.5, (mode.driftEntryDeg ?? spec.tyres.slipPeakDeg) - driftBiasBoost);
    const driftEntryDeg = state.handbrakeGrace > 0 ? Math.min(baseDriftEntry, 4.5) : baseDriftEntry;
    const slipOver = Math.max(0, (absSlipDegAbs - driftEntryDeg) / 26);
    const extremeSpinDrop = absSlipDegAbs > 65 ? Math.max(0.48, 1 - (absSlipDegAbs - 65) / 45) : 1.0;

    state.isDrifting = grounded >= 2 && vMag > 10 && absSlipDegAbs > 9.5 && (handbrake || state.handbrakeGrace > 0 || Math.abs(steerIn) > 0.1 || Math.abs(reqDrive[2]) > 800);

    const circleFloor = mode.id === 'normal' ? 0.50 : 0.38;
    const circleStrength = mode.id === 'normal' ? 0.48 : 0.68;
    const gripScale = mode.gripScale ?? 1.25;
    const rearGripBias = mode.rearGripBias ?? 1.18;
    const frontGripBias = mode.frontGripBias ?? 0.95;
    let peakSpin = 0;

    for (let i = 0; i < 4; i++) {
      const isRear = i >= 2;
      const surf = surfs[i];
      const muPeak = spec.tyres.muPeak * surf.mu * (1 + (state.tuneLevel - 1) * 0.025);
      const maxLongTireForce = Math.max(600, fz[i] * muPeak);

      let fxBrake = reqBrake[i];
      if (mode.absEnabled && fxBrake > maxLongTireForce * 0.94) fxBrake = maxLongTireForce * 0.94;

      // Rapier skips wheelBrake if wheelEngineForce != 0; disengage drive/coast on braking wheels
      let fxDrive = fxBrake > 1 ? 0 : reqDrive[i];
      if (fxDrive > maxLongTireForce * 0.88) {
        peakSpin = Math.max(peakSpin, Math.min(1, (fxDrive - maxLongTireForce * 0.88) / Math.max(1, maxLongTireForce)));
      }
      // Smart TCS: keeps straight-line traction clean, trims wheelspin only when sliding or turning aggressively
      if (mode.tcEnabled && !handbrake && fxDrive > 0) {
        const cornerScale = Math.abs(steerIn) > 0.25 ? 0.86 : 0.96;
        const slideCap = (absSlipDegAbs > 11 && state.handbrakeGrace <= 0) ? maxLongTireForce * 0.72 : maxLongTireForce * cornerScale;
        if (fxDrive > slideCap) fxDrive = slideCap;
      }

      const fxUsed = Math.min(maxLongTireForce, Math.abs(fxDrive) + fxBrake);
      if (Math.abs(fxDrive) > maxLongTireForce) fxDrive = Math.sign(fxDrive) * maxLongTireForce;

      const circleBudget = Math.sqrt(Math.max(circleFloor, 1.0 - circleStrength * Math.pow(Math.min(0.95, fxUsed / maxLongTireForce), 2)));
      if (i === 3) state.wheelspinRatio += (peakSpin - state.wheelspinRatio) * Math.min(1, dt * 12);

      let driftGripFactor = isRear ? rearGripBias : frontGripBias;
      const liftingToRecover = !handbrake && throttle < 0.30;
      if (isRear) {
        if (handbrake) {
          driftGripFactor = spec.tyres.driftBias > 0.85 ? 0.38 : 0.44;
        } else if (liftingToRecover) {
          // Lifting off throttle restores rear lateral bite cleanly so slides straighten out smoothly
          driftGripFactor = rearGripBias * 1.06;
        } else if (state.handbrakeGrace > 0 && throttle > 0.55) {
          // Smoothly sustain handbrake-initiated slide while player stays on throttle
          const targetSlide = drv.layout === 'RWD'
            ? (spec.tyres.driftBias > 0.85 ? 0.72 : 0.80)
            : 0.86;
          driftGripFactor = THREE.MathUtils.lerp(targetSlide, rearGripBias, 1 - state.handbrakeGrace / 0.65);
        } else if (drv.layout === 'RWD' && throttle > 0.75 && absSlipDegAbs > driftEntryDeg && spec.tyres.driftBias > 0.65) {
          driftGripFactor = THREE.MathUtils.lerp(rearGripBias * 0.92, Math.max(0.76, spec.tyres.slidePlateau * 0.86), Math.min(1, slipOver));
        } else if (absSlipDegAbs > driftEntryDeg) {
          driftGripFactor = THREE.MathUtils.lerp(rearGripBias * 0.96, Math.max(0.82, spec.tyres.slidePlateau * 0.94), Math.min(1, slipOver));
        }
      } else if (absSlipDegAbs > 16 && throttle > 0.45) {
        driftGripFactor = frontGripBias * THREE.MathUtils.lerp(1.0, 0.86, Math.min(1, (absSlipDegAbs - 16) / 26));
      }

      const latGripEff = spec.tyres.latGrip * gripScale * surf.latScale * circleBudget * driftGripFactor * extremeSpinDrop;
      const slipEff = muPeak * (isRear && handbrake ? (spec.tyres.driftBias > 0.85 ? 0.52 : 0.62) : 1.18 * driftGripFactor) * circleBudget * extremeSpinDrop;

      veh.setWheelEngineForce(i, Math.abs(fxDrive) > 1 ? fxDrive : 0);
      veh.setWheelBrake(i, fxBrake * dt * 1.15);
      veh.setWheelFrictionSlip(i, Math.max(0.32, slipEff));
      veh.setWheelSideFrictionStiffness(i, Math.max(0.25, latGripEff));
    }

    // Aero Drag + Downforce + Anti-Roll + Normal-mode yaw stability
    chassis.resetForces(false);
    chassis.resetTorques(false);
    if (vMag > 0.2) {
      const aeroMag = 0.5 * 1.225 * spec.tyres.aeroCdA * vMag * vMag;
      const rollingCoef = surfs[0].rollingDrag || 0.016;
      const rollMag = grounded > 0 ? (spec.mass * 9.81 * rollingCoef) : (aeroMag * 0.1);
      const totalDrag = aeroMag + rollMag;
      chassis.addForce({
        x: -(lin.x / vMag) * totalDrag,
        y: -(lin.y / vMag) * (aeroMag * 0.25),
        z: -(lin.z / vMag) * totalDrag
      }, true);
    }
    if (grounded > 0 && vFwd > 5) {
      const downforceMag = 0.5 * 1.225 * spec.tyres.downforceClA * vFwd * vFwd;
      chassis.addForce({ x: 0, y: -downforceMag, z: 0 }, true);
    }

    const rollSin = THREE.MathUtils.clamp(_vUp.dot(_vLeft), -0.8, 0.8);
    const av = chassis.angvel();
    const angRollVel = _vFwd.x * av.x + _vFwd.y * av.y + _vFwd.z * av.z;
    const antiRollTorque = (-rollSin * gc.antiRoll) - angRollVel * (gc.antiRoll * 0.14);
    let yawStab = 0;
    if (grounded >= 2) {
      const yawRate = _vUp.x * av.x + _vUp.y * av.y + _vUp.z * av.z;
      yawStab = -yawRate * mode.yawDamping * spec.mass * 0.48;

      // High-angle yaw cushion keeps drifts in the controllable 20-48 deg sweet spot instead of snapping 85 deg
      if (absSlipDegAbs > 32 && vMag > 5) {
        const highAngleRatio = Math.min(1.8, (absSlipDegAbs - 32) / 20);
        yawStab += -yawRate * spec.mass * (mode.id === 'normal' ? 1.85 : 1.55) * highAngleRatio;
        if (!handbrake) {
          yawStab += Math.sin(slipRad) * spec.mass * (mode.id === 'normal' ? 2.8 : 2.3) * highAngleRatio;
        }
      }

      // Electronic Stability Control (ESC): catches excessive rotation & aligns nose naturally when lifting off
      const escStart = mode.escStartDeg ?? 11.0;
      const releasing = throttle < 0.28 && Math.abs(steerIn) < 0.22;
      if (mode.stabilityAssist > 0 && !handbrake && vMag > 4) {
        const surfMu = surfs[2] ? (spec.tyres.muPeak * surfs[2].mu) : spec.tyres.muPeak;
        const maxGripYaw = (surfMu * 9.81 * 1.15) / Math.max(7.5, Math.abs(vFwd));
        const excessYaw = Math.max(0, Math.abs(yawRate) - maxGripYaw);
        if (excessYaw > 0.04) {
          yawStab += -Math.sign(yawRate) * excessYaw * mode.stabilityAssist * spec.mass * 2.4;
        }
        if (absSlipDegAbs > escStart) {
          const slipScale = Math.min(1.5, (absSlipDegAbs - escStart) / 16);
          const recoverGain = releasing ? 1.85 : (spec.tyres.driftBias > 0.75 && throttle > 0.55 ? 0.55 : 1.15);
          // Positive slipRad (velocity left of nose) needs +yaw torque to turn nose back toward velocity
          yawStab += Math.sin(slipRad) * mode.stabilityAssist * spec.mass * 2.8 * slipScale * recoverGain;
        }
      } else if (releasing && absSlipDegAbs > 6 && vMag > 4) {
        // Natural self-aligning tire pneumatic trail torque when off throttle
        yawStab += Math.sin(slipRad) * spec.mass * 1.4;
      }
    }
    chassis.addTorque({
      x: _vFwd.x * antiRollTorque + _vUp.x * yawStab,
      y: _vFwd.y * antiRollTorque + _vUp.y * yawStab,
      z: _vFwd.z * antiRollTorque + _vUp.z * yawStab
    }, true);

    veh.updateVehicle(
      dt,
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS | RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC,
      GROUPS.WHEEL_QUERY
    );
    if (!inputs.deferWorldStep) {
      world.step();
      syncPostStep(debugLogFn);
    }
  }

  function syncPostStep(debugLogFn = null) {
    const np = chassis.translation();
    const nq = chassis.rotation();
    state.currPos.set(np.x, np.y, np.z);
    state.currQuat.set(nq.x, nq.y, nq.z, nq.w);

    // Record live wheel contact & ray telemetry for debug mode and diagnostics
    for (let i = 0; i < 4; i++) {
      const wd = state.wheelDebug[i];
      const inC = veh.wheelIsInContact(i);
      const hp = veh.wheelHardPoint(i);
      const cp = veh.wheelContactPoint(i);
      const cn = veh.wheelContactNormal(i);
      const sl = veh.wheelSuspensionLength(i) ?? gc.restLength;
      const sf = veh.wheelSuspensionForce(i) ?? 0;
      const col = inC ? veh.wheelGroundObject(i) : null;

      wd.inContact = inC;
      if (hp) wd.hardPoint = { x: hp.x, y: hp.y, z: hp.z };
      if (cp) wd.contactPoint = { x: cp.x, y: cp.y, z: cp.z };
      if (cn) wd.contactNormal = { x: cn.x, y: cn.y, z: cn.z };
      wd.suspLength = sl;
      wd.suspComp = THREE.MathUtils.clamp((gc.restLength - sl) / Math.max(0.05, gc.maxTravel), -1, 1);
      wd.suspForce = sf;
      wd.colliderHandle = col ? col.handle : null;
      wd.surfaceId = col && col.userData ? col.userData.label : (inC ? 'solid' : 'air');
      wd.isBridge = Boolean(col && col.userData && col.userData.isBridge);

      if (debugLogFn && (!inC || (cp && Math.abs(cp.y - np.y) > 2.5))) {
        debugLogFn({
          carId: state.carId,
          wheelIndex: i,
          hardPoint: wd.hardPoint,
          inContact: inC,
          contactPoint: wd.contactPoint,
          colliderHandle: wd.colliderHandle,
          surfaceId: wd.surfaceId,
          normal: wd.contactNormal,
          suspLength: wd.suspLength,
          chassisPos: { x: np.x, y: np.y, z: np.z },
          linvel: chassis.linvel(),
          dt
        });
      }
    }
  }

  function teleportPose(x, y, z, yawRad = 0, optsPose = {}) {
    const qNew = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
    const bodyY = y + state.restRideHeight + 0.04;
    chassis.setTranslation({ x, y: bodyY, z }, true);
    chassis.setRotation({ x: qNew.x, y: qNew.y, z: qNew.z, w: qNew.w }, true);
    chassis.setLinvel({ x: 0, y: 0, z: 0 }, true);
    chassis.setAngvel({ x: 0, y: 0, z: 0 }, true);
    state.steerCurrent = 0;
    state.throttleCurrent = 0;
    state.handbrakeGrace = 0;
    state.gear = typeof optsPose.gear === 'number' ? optsPose.gear : 1;
    state.rpm = spec.drivetrain.idleRpm;
    state.revLimiterActive = false;
    state.limiterPhase = 0;
    state.prevPos.set(x, bodyY, z);
    state.currPos.set(x, bodyY, z);
    state.prevQuat.copy(qNew);
    state.currQuat.copy(qNew);
    veh.updateVehicle(FIXED_DT, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS | RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC, GROUPS.WHEEL_QUERY);
  }

  function restoreSnapshot(snap) {
    if (!snap) return;
    chassis.setTranslation({ x: snap.x, y: snap.y, z: snap.z }, true);
    chassis.setRotation({ x: snap.qx, y: snap.qy, z: snap.qz, w: snap.qw }, true);
    chassis.setLinvel({ x: snap.vx || 0, y: snap.vy || 0, z: snap.vz || 0 }, true);
    chassis.setAngvel({ x: snap.avx || 0, y: snap.avy || 0, z: snap.avz || 0 }, true);
    state.steerCurrent = snap.steer || 0;
    state.throttleCurrent = snap.throttle || 0;
    state.handbrakeGrace = snap.hbGrace || 0;
    state.gear = snap.gear ?? 1;
    state.rpm = snap.rpm ?? spec.drivetrain.idleRpm;
    state.shiftTimer = snap.shiftTimer || 0;
    state.revLimiterActive = Boolean(snap.revLimiterActive);
    state.limiterPhase = snap.limiterPhase || 0;
    const lv = chassis.linvel();
    state.speedMs = Math.hypot(lv.x, lv.z);
    state.speedKmh = state.speedMs * 3.6;
    state.prevPos.set(snap.x, snap.y, snap.z);
    state.currPos.set(snap.x, snap.y, snap.z);
    state.prevQuat.set(snap.qx, snap.qy, snap.qz, snap.qw);
    state.currQuat.set(snap.qx, snap.qy, snap.qz, snap.qw);
    veh.updateVehicle(FIXED_DT, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS | RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC, GROUPS.WHEEL_QUERY);
  }

  function getInterpolatedPose(alpha, outPos, outQuat) {
    const a = Math.max(0, Math.min(1, alpha));
    outPos.lerpVectors(state.prevPos, state.currPos, a);
    outQuat.slerpQuaternions(state.prevQuat, state.currQuat, a);
  }

  function destroy() {
    try { world.removeVehicleController(veh); } catch {}
    try { world.removeRigidBody(chassis); } catch {}
  }

  return {
    state,
    step: stepPhysicsSubstep,
    syncPostStep,
    teleportPose,
    restoreSnapshot,
    getInterpolatedPose,
    destroy
  };
}

/**
 * Toggleable Physics Debug Overlay:
 * Renders chassis cuboid wireframe, center of mass marker, Rapier track colliders,
 * 4 suspension raycasts, contact hit points, contact surface normals, and live telemetry.
 */
export function createPhysicsDebugOverlay(scene, physicsWorldObj) {
  const root = new THREE.Group();
  root.visible = false;
  scene.add(root);

  let enabled = false;
  let trackLines = null;
  let chassisBox = null;
  let comSphere = null;
  const wheelObjs = [];

  const hitGeo = new THREE.SphereGeometry(0.11, 8, 8);
  const rayMatHit = new THREE.LineBasicMaterial({ color: 0x22c55e });
  const rayMatMiss = new THREE.LineBasicMaterial({ color: 0xef4444 });
  const normMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
  const hitMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });

  for (let i = 0; i < 4; i++) {
    const rayGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, -1, 0)]);
    const rayLine = new THREE.Line(rayGeo, rayMatHit);
    const normGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]);
    const normLine = new THREE.Line(normGeo, normMat);
    const hitDot = new THREE.Mesh(hitGeo, hitMat);
    root.add(rayLine, normLine, hitDot);
    wheelObjs.push({ rayLine, normLine, hitDot });
  }

  comSphere = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 10), new THREE.MeshBasicMaterial({ color: 0xf472b6 }));
  root.add(comSphere);

  function rebuildTrackWireframe() {
    if (trackLines) {
      root.remove(trackLines);
      trackLines.geometry.dispose();
      trackLines.material.dispose();
      trackLines = null;
    }
    if (!physicsWorldObj || !physicsWorldObj.world) return;
    const { vertices, colors } = physicsWorldObj.world.debugRender();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 4));
    trackLines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.72 }));
    trackLines.frustumCulled = false;
    root.add(trackLines);
  }

  function ensureChassisBox(spec) {
    if (chassisBox) { root.remove(chassisBox); chassisBox.geometry.dispose(); }
    const [hx, hy, hz] = spec.glb.halfExtents;
    const boxGeo = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
    const edges = new THREE.EdgesGeometry(boxGeo);
    boxGeo.dispose();
    chassisBox = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x22d3ee }));
    root.add(chassisBox);
  }

  function setEnabled(flag, spec) {
    enabled = Boolean(flag);
    root.visible = enabled;
    if (enabled) {
      ensureChassisBox(spec);
      if (!trackLines) rebuildTrackWireframe();
    }
  }

  function update(vehCtrl) {
    if (!enabled || !vehCtrl) return;
    const st = vehCtrl.state;
    const gc = st.spec.glb;
    if (!chassisBox) ensureChassisBox(st.spec);

    const t = st.chassis.translation();
    const r = st.chassis.rotation();
    const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const colOff = new THREE.Vector3(0, gc.chassisColliderYOffset, 0).applyQuaternion(q);
    chassisBox.position.set(t.x + colOff.x, t.y + colOff.y, t.z + colOff.z);
    chassisBox.quaternion.copy(q);

    const com = st.chassis.localCom();
    const comW = new THREE.Vector3(com.x, com.y, com.z).applyQuaternion(q);
    comSphere.position.set(t.x + comW.x, t.y + comW.y, t.z + comW.z);

    const downDir = new THREE.Vector3(0, -1, 0).applyQuaternion(q);
    const maxRay = gc.restLength + gc.maxTravel + gc.radiusF;

    st.wheelDebug.forEach((wd, i) => {
      const wo = wheelObjs[i];
      const hp = wd.hardPoint;
      const rayAttr = wo.rayLine.geometry.attributes.position;
      rayAttr.setXYZ(0, hp.x, hp.y, hp.z);
      if (wd.inContact) {
        wo.rayLine.material = rayMatHit;
        rayAttr.setXYZ(1, wd.contactPoint.x, wd.contactPoint.y, wd.contactPoint.z);
        wo.hitDot.visible = true;
        wo.hitDot.position.set(wd.contactPoint.x, wd.contactPoint.y, wd.contactPoint.z);
        wo.normLine.visible = true;
        const nAttr = wo.normLine.geometry.attributes.position;
        nAttr.setXYZ(0, wd.contactPoint.x, wd.contactPoint.y, wd.contactPoint.z);
        nAttr.setXYZ(1, wd.contactPoint.x + wd.contactNormal.x * 0.9, wd.contactPoint.y + wd.contactNormal.y * 0.9, wd.contactPoint.z + wd.contactNormal.z * 0.9);
        nAttr.needsUpdate = true;
      } else {
        wo.rayLine.material = rayMatMiss;
        rayAttr.setXYZ(1, hp.x + downDir.x * maxRay, hp.y + downDir.y * maxRay, hp.z + downDir.z * maxRay);
        wo.hitDot.visible = false;
        wo.normLine.visible = false;
      }
      rayAttr.needsUpdate = true;
    });
  }

  function dispose() {
    scene.remove(root);
    if (trackLines) { trackLines.geometry.dispose(); trackLines.material.dispose(); }
    if (chassisBox) { chassisBox.geometry.dispose(); chassisBox.material.dispose(); }
    wheelObjs.forEach((wo) => { wo.rayLine.geometry.dispose(); wo.normLine.geometry.dispose(); });
    hitGeo.dispose();
  }

  return { setEnabled, isEnabled: () => enabled, update, rebuildTrackWireframe, dispose };
}
