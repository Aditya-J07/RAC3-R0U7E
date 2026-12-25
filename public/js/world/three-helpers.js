import * as THREE from '/vendor/three/three.module.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { getEffectiveSfxGain, onAudioVolumeChange } from './audio-manager.js';

export { THREE };

const gltfLoader = new GLTFLoader();
const texLoader = new THREE.TextureLoader();
const GLB_CACHE = new Map();
const GLB_RAW_CACHE = new Map();
const FILE_TEX_CACHE = {};

export function loadGlbWithAnimations(url) {
  if (!GLB_RAW_CACHE.has(url)) {
    const prom = new Promise((resolve, reject) => {
      gltfLoader.load(url, (gltf) => {
        const scene = gltf.scene || (gltf.scenes && gltf.scenes[0]);
        if (!scene) return reject(new Error('Empty GLTF'));
        resolve({ scene, animations: gltf.animations || [] });
      }, undefined, reject);
    });
    GLB_RAW_CACHE.set(url, prom);
  }
  return GLB_RAW_CACHE.get(url);
}

/**
 * Apply Three.js webgl_materials_car-inspired clearcoat paint, glossy glass,
 * metallic trim/rims, and rubber tyres for showroom / loading previews.
 */
export function applyShowroomMaterials(root, { paintHex = null } = {}) {
  if (!root) return;
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const nm = `${o.name || ''} ${o.material.name || ''}`.toLowerCase();
    const m = o.material.clone();
    if (/glass|windshield|windscreen|window|canopy/i.test(nm)) {
      m.color.setHex(0x090f1a);
      m.metalness = 0.15;
      m.roughness = 0.06;
      m.transparent = true;
      m.opacity = 0.62;
      m.envMapIntensity = 1.45;
      if ('clearcoat' in m) { m.clearcoat = 1.0; m.clearcoatRoughness = 0.05; }
    } else if (/tire|tyre|rubber/i.test(nm)) {
      m.roughness = 0.85;
      m.metalness = 0.08;
      m.envMapIntensity = 0.55;
    } else if (/chrome|rim|alloy|caliper|exhaust|metal|steel/i.test(nm)) {
      m.metalness = Math.max(0.85, m.metalness || 0);
      m.roughness = Math.min(0.24, m.roughness ?? 0.2);
      m.envMapIntensity = 1.35;
    } else if (/body|paint|chassis|hood|door|fender|roof|spoiler|bumper|shell|carpaint/i.test(nm) || (paintHex && /material_0|mat_0/i.test(nm))) {
      if (paintHex && !m.map) m.color.setHex(paintHex);
      m.metalness = Math.max(0.55, m.metalness || 0);
      m.roughness = Math.min(0.22, m.roughness ?? 0.18);
      m.envMapIntensity = 1.28;
      if ('clearcoat' in m) { m.clearcoat = 1.0; m.clearcoatRoughness = 0.06; }
    } else {
      m.envMapIntensity = Math.max(0.9, m.envMapIntensity ?? 1.0);
    }
    m.needsUpdate = true;
    o.material = m;
  });
}

export function fileTex(url, repX = 1, repY = 1, srgb = true) {
  const key = `${url}_${repX}_${repY}_${srgb}`;
  if (FILE_TEX_CACHE[key]) return FILE_TEX_CACHE[key];
  const t = texLoader.load(url);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repX, repY);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  FILE_TEX_CACHE[key] = t;
  return t;
}

export function asphaltTex(repX = 1, repY = 1) { return fileTex('/assets/textures/asphalt_track_diff.jpg', repX, repY, true); }
export function asphaltRoughTex(repX = 1, repY = 1) { return fileTex('/assets/textures/asphalt_rough.jpg', repX, repY, false); }
export function sandTex(repX = 24, repY = 24) { return fileTex('/assets/textures/gravelly_sand_diff.jpg', repX, repY, true); }
export function cliffTex(repX = 24, repY = 24) { return fileTex('/assets/textures/marble_cliff_diff.jpg', repX, repY, true); }
export function rockyTex(repX = 24, repY = 24) { return fileTex('/assets/textures/rocky_terrain_diff.jpg', repX, repY, true); }

function bakeMergeGroup(container, children, pivotPos, name) {
  container.updateMatrixWorld(true);
  const invContainer = new THREE.Matrix4().copy(container.matrixWorld).invert();
  const invPivot = new THREE.Matrix4().makeTranslation(-pivotPos.x, -pivotPos.y, -pivotPos.z);
  const byMat = new Map();
  for (const obj of children) {
    obj.traverse((m) => {
      if (!m.isMesh || !m.geometry) return;
      let g = m.geometry.clone();
      if (g.index) g = g.toNonIndexed();
      if (!g.attributes.normal) g.computeVertexNormals();
      for (const k of Object.keys(g.attributes)) {
        if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
      }
      const relMat = new THREE.Matrix4().multiplyMatrices(invContainer, m.matrixWorld);
      g.applyMatrix4(relMat);
      g.applyMatrix4(invPivot);
      if (!byMat.has(m.material)) byMat.set(m.material, []);
      byMat.get(m.material).push(g);
    });
  }
  const grp = new THREE.Group();
  grp.name = name;
  grp.position.copy(pivotPos);
  for (const [mat, geos] of byMat.entries()) {
    const allHaveUv = geos.every((g) => Boolean(g.attributes.uv));
    if (!allHaveUv) geos.forEach((g) => g.deleteAttribute('uv'));
    const merged = mergeGeometries(geos, false);
    if (merged) grp.add(new THREE.Mesh(merged, mat));
    geos.forEach((g) => g.dispose());
  }
  return grp;
}

const SHADOW_PROXY_MAT = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });

function optimizeGlbTemplate(root, castShadow) {
  root.updateMatrixWorld(true);
  // Merge high-draw-call Sketchfab wheel & caliper fragments (e.g. 426-2,241 draw calls -> 4-5 draw calls)
  const combWheels = [];
  const combCalipers = [];
  root.traverse((o) => {
    const nm = o.name || '';
    if (/^Combined3DWheel_/i.test(nm) && o.children.length > 8) combWheels.push(o);
    else if (/^CombinedCalliperZone/i.test(nm) && o.children.length > 8) combCalipers.push(o);
  });
  for (const combW of combWheels) {
    const hubs = { fl: [], fr: [], bl: [], br: [] };
    [...combW.children].forEach((ch) => {
      const key = (ch.position.z >= 0 ? 'f' : 'b') + (ch.position.x >= 0 ? 'l' : 'r');
      hubs[key].push(ch);
    });
    const built = Object.entries(hubs)
      .filter(([, kids]) => kids.length)
      .map(([k, kids]) => bakeMergeGroup(combW, kids, kids[0].position, 'splitWheel_' + k));
    combW.clear();
    built.forEach((grp) => combW.add(grp));
  }
  for (const combC of combCalipers) {
    const mergedCal = bakeMergeGroup(combC, [...combC.children], new THREE.Vector3(), 'mergedCalipers');
    combC.clear();
    combC.add(mergedCal);
  }

  let totalTris = 0;
  root.traverse((o) => {
    if (!o.isMesh) return;
    if (o.isSkinnedMesh) o.frustumCulled = false;
    const g = o.geometry;
    totalTris += g ? (g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0)) : 0;
    // Eliminate expensive transmission second-scene render pass on glass materials
    if (o.material && o.material.transmission > 0) {
      const isRed = /red/i.test(o.material.name || '');
      o.material.transmission = 0;
      o.material.clearcoat = 0;
      o.material.transparent = true;
      o.material.opacity = isRed ? 0.78 : 0.84;
      o.material.roughness = 0.14;
      o.material.metalness = 0.35;
      if (!isRed) o.material.color.setHex(0x0b111c);
      o.material.needsUpdate = true;
    }
  });

  const isHeavy = totalTris > 45000;
  root.userData.useProxyShadow = isHeavy;
  root.traverse((o) => {
    if (!o.isMesh) return;
    if (isHeavy && /SeatBelt|WindowInside|Interior_Geo|InteriorA/i.test(o.name || '')) {
      o.visible = false;
      o.castShadow = false;
      o.receiveShadow = false;
      return;
    }
    o.castShadow = isHeavy ? false : castShadow;
    o.receiveShadow = !isHeavy;
  });

  // Merge excess static body/trim meshes by material to slash draw calls on high-mesh GLBs
  const WHEEL_NODE_RE = /^(bone_wheel_|3DWheel_|Wheel_|splitWheel_|wheel|bug_veyron_09_wheel_|mesh_4_7nr|mesh_20_40nr|Object_5$|Object_10$|Object_15$|Object_42$|jeskoLOD_A_(?:TYRE|WHEEL|ROTOR)_mm_|LOD_A_(?:TYRE|WHEEL|ROTOR)_mm_)/i;
  const staticMeshes = [];
  root.traverse((o) => {
    if (!o.isMesh || o.isSkinnedMesh || !o.visible || !o.geometry) return;
    let p = o;
    let isProtected = /glows|flare/i.test(o.name || '');
    while (p && !isProtected) {
      if (WHEEL_NODE_RE.test(p.name || '')) isProtected = true;
      p = p.parent;
    }
    if (!isProtected) staticMeshes.push(o);
  });

  if (staticMeshes.length > 36) {
    root.updateMatrixWorld(true);
    const byMat = new Map();
    for (const m of staticMeshes) {
      if (Array.isArray(m.material) || !m.geometry.attributes.position) continue;
      let g = m.geometry.clone();
      if (g.index) g = g.toNonIndexed();
      if (!g.attributes.normal) g.computeVertexNormals();
      for (const k of Object.keys(g.attributes)) {
        if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
      }
      g.applyMatrix4(m.matrixWorld);
      if (!byMat.has(m.material)) byMat.set(m.material, { geos: [], cast: m.castShadow, recv: m.receiveShadow });
      byMat.get(m.material).geos.push(g);
      m.visible = false;
      m.parent?.remove(m);
    }
    for (const [mat, info] of byMat.entries()) {
      const allUv = info.geos.every((g) => Boolean(g.attributes.uv));
      if (!allUv) info.geos.forEach((g) => g.deleteAttribute('uv'));
      const merged = mergeGeometries(info.geos, false);
      if (merged) {
        const mesh = new THREE.Mesh(merged, mat);
        mesh.name = 'mergedStatic_' + (mat.name || 'mat');
        mesh.castShadow = info.cast;
        mesh.receiveShadow = info.recv;
        root.add(mesh);
      }
      info.geos.forEach((g) => g.dispose());
    }
  }
}

export function disposeClonedMaterials(root) {
  if (!root) return;
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    mats.forEach((m) => { try { m.dispose(); } catch {} });
  });
}

export function loadGlbModel(url, { targetHeight = null, targetLength = null, targetWidth = null, rotY = 0, groundY = true, castShadow = true, ignoreGlowBounds = false } = {}) {
  let prom = GLB_CACHE.get(url);
  if (!prom) {
    prom = new Promise((resolve, reject) => {
      gltfLoader.load(url, (gltf) => {
        const root = gltf.scene || (gltf.scenes && gltf.scenes[0]);
        if (!root) return reject(new Error('Empty GLTF'));
        optimizeGlbTemplate(root, castShadow);
        resolve(root);
      }, undefined, reject);
    });
    GLB_CACHE.set(url, prom);
  }
  return prom.then((template) => {
    let hasSkinned = false;
    template.traverse((o) => { if (o.isSkinnedMesh) hasSkinned = true; });
    const clone = hasSkinned ? cloneSkinned(template) : template.clone(true);
    if (rotY) clone.rotation.y = rotY;
    clone.updateMatrixWorld(true);

    const cacheKey = `${rotY || 0}|${ignoreGlowBounds ? 1 : 0}`;
    const cacheMap = template.userData._normBoundsCache || (template.userData._normBoundsCache = Object.create(null));
    let cached = cacheMap[cacheKey];
    if (!cached) {
      const box = new THREE.Box3();
      const tmpV = new THREE.Vector3();
      if (hasSkinned) {
        clone.traverse((o) => {
          if (!o.isMesh) return;
          if (ignoreGlowBounds && /glows|flare/i.test(o.name || '')) return;
          if (o.isSkinnedMesh) {
            o.skeleton && o.skeleton.update();
            const pos = o.geometry && o.geometry.attributes && o.geometry.attributes.position;
            if (pos) {
              for (let i = 0; i < pos.count; i++) {
                tmpV.fromBufferAttribute(pos, i);
                o.applyBoneTransform(i, tmpV);
                tmpV.applyMatrix4(o.matrixWorld);
                box.expandByPoint(tmpV);
              }
            }
          } else {
            box.expandByObject(o);
          }
        });
      } else if (ignoreGlowBounds) {
        clone.traverse((o) => {
          if (o.isMesh && !/glows|flare/i.test(o.name || '')) {
            box.expandByObject(o);
          }
        });
      }
      if (box.isEmpty()) box.setFromObject(clone);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      cached = { minY: box.min.y, size, center };
      cacheMap[cacheKey] = cached;
    }
    const { minY, size, center } = cached;

    let sc = 1;
    if (targetLength && size.z > 0.001) sc = targetLength / size.z;
    else if (targetWidth && size.x > 0.001) sc = targetWidth / size.x;
    else if (targetHeight && size.y > 0.001) sc = targetHeight / size.y;

    const wrap = new THREE.Group();
    clone.scale.setScalar(sc);
    clone.position.set(-center.x * sc, groundY ? -minY * sc : -center.y * sc, -center.z * sc);
    wrap.add(clone);
    if (template.userData.useProxyShadow && castShadow) {
      const shProxy = new THREE.Mesh(
        new THREE.BoxGeometry(size.x * sc * 0.84, size.y * sc * 0.68, size.z * sc * 0.88),
        SHADOW_PROXY_MAT
      );
      shProxy.position.set(0, size.y * sc * 0.38, 0);
      shProxy.castShadow = true;
      shProxy.receiveShadow = false;
      wrap.add(shProxy);
    }
    return wrap;
  });
}

export function spawnGlbProp(parent, url, x, y, z, rotY = 0, opts = {}) {
  const holder = new THREE.Group();
  holder.position.set(x, y, z);
  holder.rotation.y = rotY;
  parent.add(holder);
  loadGlbModel(url, opts).then((m) => { if (holder.parent) holder.add(m); }).catch(() => {});
  return holder;
}

/**
 * Loads a Kenney Racing Kit modular tile preserving its (x: [0..W], z: [-D..0])
 * local mesh socket and shifting by (-0.5*tileSize, 0, 0) so the entry edge centerline
 * sits cleanly at (0, 0, 0).
 */
export function spawnKenneyTile(parent, url, x, y, z, rotY = 0, tileSize = 16, castShadow = false) {
  const holder = new THREE.Group();
  holder.position.set(x, y, z);
  holder.rotation.y = rotY;
  parent.add(holder);
  loadGlbModel(url, { castShadow }); // ensure cached via GLB_CACHE
  const prom = GLB_CACHE.get(url);
  if (prom) {
    prom.then((template) => {
      if (!holder.parent) return;
      const clone = template.clone(true);
      clone.traverse((o) => {
        if (o.isNode || o.isObject3D) {
          // Strip Kenney export offset [-0.35, -0.01, -0.65] on root mesh child
          if (o.parent === clone && o.position) o.position.set(0, 0, 0);
        }
      });
      clone.scale.setScalar(tileSize);
      clone.position.set(-0.5 * tileSize, 0, 0);
      holder.add(clone);
    }).catch(() => {});
  }
  return holder;
}

export const QUALITY_PRESETS = {
  low:    { dpr: 1,    shadows: false, shadowSize: 512,  aa: false, fogFar: 130 },
  medium: { dpr: 1.25, shadows: true,  shadowSize: 1024, aa: true,  fogFar: 180 },
  high:   { dpr: 1.5,  shadows: true,  shadowSize: 2048, aa: true,  fogFar: 240 },
  ultra:  { dpr: 2,    shadows: true,  shadowSize: 2048, aa: true,  fogFar: 300 }
};

/* =====================================================================
   Procedural CanvasTextures (Cached)
   ===================================================================== */
const TEX_CACHE = {};
export function makeCanvasTex(key, w, h, fn, repeat = 1) {
  const fullKey = `${key}_${repeat}`;
  if (TEX_CACHE[fullKey]) return TEX_CACHE[fullKey];
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  fn(cv.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = 4;
  TEX_CACHE[fullKey] = t;
  return t;
}

export function grassTex(rep = 28, c1 = '#224c2a', c2 = '#2e6336') {
  return makeCanvasTex(`grass_${c1}_${c2}`, 256, 256, (g, w, h) => {
    g.fillStyle = c1; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 4500; i++) {
      g.fillStyle = Math.random() < 0.5 ? c2 : 'rgba(0,0,0,0.14)';
      g.fillRect(Math.random() * w, Math.random() * h, 3, 3);
    }
  }, rep);
}

export function roadTex(rep = 12) {
  return makeCanvasTex('asphalt', 256, 256, (g, w, h) => {
    g.fillStyle = '#242836'; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 5000; i++) {
      g.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.18)';
      g.fillRect(Math.random() * w, Math.random() * h, 2, 2);
    }
  }, rep);
}

export function stoneTex(rep = 4, c1 = '#9c7853', c2 = '#6b4e31') {
  return makeCanvasTex(`stone_${c1}`, 256, 256, (g, w, h) => {
    g.fillStyle = c1; g.fillRect(0, 0, w, h);
    g.strokeStyle = c2; g.lineWidth = 3;
    for (let y = 0; y < h; y += 32) {
      g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke();
      for (let x = ((y / 32) % 2) * 32; x < w; x += 64) {
        g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 32); g.stroke();
      }
    }
    for (let i = 0; i < 2500; i++) {
      g.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.06)';
      g.fillRect(Math.random() * w, Math.random() * h, 2, 2);
    }
  }, rep);
}

export function buildingTex(baseHex = '#242d47', litHex = '#fde68a') {
  return makeCanvasTex(`bldg_${baseHex}_${litHex}`, 256, 256, (g, w, h) => {
    g.fillStyle = baseHex; g.fillRect(0, 0, w, h);
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 6; c++) {
        const lit = Math.random() < 0.58;
        g.fillStyle = lit ? litHex : '#111827';
        g.globalAlpha = lit ? 0.85 : 0.7;
        g.fillRect(14 + c * 40, 12 + r * 30, 22, 18);
      }
    }
    g.globalAlpha = 1;
  }, 1);
}

export function glowTex() {
  return makeCanvasTex('glow_orb', 64, 64, (g) => {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, '#fff');
    gr.addColorStop(0.28, 'rgba(255,255,255,0.75)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  }, 1);
}

export function pitchStripeTex() {
  return makeCanvasTex('pitch_stripes', 256, 256, (g, w, h) => {
    for (let i = 0; i < 8; i++) {
      g.fillStyle = i % 2 === 0 ? '#1b7f3e' : '#156b32';
      g.fillRect(i * (w / 8), 0, w / 8, h);
    }
    for (let i = 0; i < 2000; i++) {
      g.fillStyle = 'rgba(255,255,255,0.03)';
      g.fillRect(Math.random() * w, Math.random() * h, 2, 2);
    }
  }, 1);
}

/* =====================================================================
   Reverb + Compressor Web Audio Synthesizer (Inspired by diwali-game)
   ===================================================================== */
let _ac = null, _out = null;
onAudioVolumeChange(() => {
  if (_ac && _out) {
    _out.gain.setTargetAtTime(0.75 * getEffectiveSfxGain(), _ac.currentTime, 0.03);
  }
});
function ensureAudio() {
  if (_ac) {
    if (_ac.state === 'suspended') _ac.resume().catch(() => {});
    return _ac;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  _ac = new AC();
  const master = _ac.createGain();
  master.gain.value = 0.75 * getEffectiveSfxGain();
  const comp = _ac.createDynamicsCompressor();
  const rev = _ac.createConvolver();
  const wet = _ac.createGain();
  wet.gain.value = 0.25;
  const len = Math.floor(_ac.sampleRate * 1.4);
  const buf = _ac.createBuffer(2, len, _ac.sampleRate);
  for (let c = 0; c < 2; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
  }
  rev.buffer = buf;
  master.connect(comp);
  master.connect(rev);
  rev.connect(wet);
  wet.connect(comp);
  comp.connect(_ac.destination);
  _out = master;
  return _ac;
}

export const mvSfx = {
  tone(f = 300, dur = 0.16, type = 'sine', v = 0.22, f2) {
    try {
      const a = ensureAudio(); if (!a) return;
      const o = a.createOscillator(), g = a.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f, a.currentTime);
      if (f2) o.frequency.exponentialRampToValueAtTime(Math.max(20, f2), a.currentTime + dur);
      g.gain.setValueAtTime(v, a.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + dur);
      o.connect(g); g.connect(_out);
      o.start(); o.stop(a.currentTime + dur);
    } catch { /* ignore */ }
  },
  noise(dur = 0.2, v = 0.2, fq = 1500, filterType = 'lowpass') {
    try {
      const a = ensureAudio(); if (!a) return;
      const n = Math.floor(a.sampleRate * dur);
      const b = a.createBuffer(1, n, a.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2);
      const src = a.createBufferSource(), f = a.createBiquadFilter(), g = a.createGain();
      f.type = filterType; f.frequency.value = fq; g.gain.value = v;
      src.buffer = b; src.connect(f); f.connect(g); g.connect(_out);
      src.start();
    } catch { /* ignore */ }
  },
  pop()     { this.tone(320, 0.11, 'triangle', 0.2, 680); },
  crack()   { this.noise(0.09, 0.45, 2800, 'highpass'); this.tone(180, 0.12, 'triangle', 0.35, 70); },
  whistle() { this.tone(540, 0.45, 'sine', 0.14, 1500); },
  cheer()   { this.noise(0.9, 0.25, 1600, 'bandpass'); [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => this.tone(f, 0.22, 'triangle', 0.18), i * 80)); },
  bell()    { [[1, 1], [2.76, 0.5], [5.4, 0.25]].forEach(([r, g]) => this.tone(520 * r, 1.4, 'sine', 0.14 * g)); },
  step()    { this.noise(0.05, 0.08, 650, 'lowpass'); },
  drift()   { this.noise(0.08, 0.1, 2200, 'bandpass'); }
};

const _audioBufCache = new Map();
function loadAudioBuffer(ac, url) {
  if (!ac || !url) return Promise.resolve(null);
  if (_audioBufCache.has(url)) return _audioBufCache.get(url);
  const p = fetch(url)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .then((ab) => (ab ? ac.decodeAudioData(ab) : null))
    .catch(() => null);
  _audioBufCache.set(url, p);
  return p;
}

export function createCarAudio(initialType = 'sports', opts = {}) {
  const ENGINE_PROFILES = {
    bmw:        { main: '/assets/audio/rally-engine-1.wav', sub: '/assets/audio/sedan-engine.ogg',   subMix: 0.22, idle: '/assets/audio/idle-1.wav', start: '/assets/audio/engine-start-1.wav', rev: '/assets/audio/engine-rev-1.wav', horn: '/assets/audio/car-horn.wav',   hornRate: 1.06, pitchBase: 0.88, pitchSpan: 1.28, filterMul: 1.18, backfireRate: 1.15, idleGainMul: 0.92, turboVol: 0.30 },
    bmwm4:      { main: '/assets/audio/rally-engine-2.wav', sub: '/assets/audio/idle-2.wav',         subMix: 0.14, idle: '/assets/audio/idle-2.wav', start: '/assets/audio/engine-start-2.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 0.98, pitchBase: 0.78, pitchSpan: 1.22, filterMul: 0.95, backfireRate: 1.02, idleGainMul: 1.05, turboVol: 0.44 },
    amg2020:    { main: '/assets/audio/v8-engine.wav',      sub: '/assets/audio/rally-engine-1.wav', subMix: 0.30, idle: '/assets/audio/idle-4.wav', start: '/assets/audio/engine-start-4.wav', rev: '/assets/audio/engine-rev-1.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.14, pitchBase: 0.78, pitchSpan: 1.14, filterMul: 1.12, backfireRate: 1.08, idleGainMul: 1.02, turboVol: 0.36 },
    jesko:      { main: '/assets/audio/rally-engine-1.wav', sub: '/assets/audio/v8-engine.wav',      subMix: 0.38, idle: '/assets/audio/idle-4.wav', start: '/assets/audio/engine-start-4.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.16, pitchBase: 0.90, pitchSpan: 1.56, filterMul: 1.38, backfireRate: 1.28, idleGainMul: 1.08, turboVol: 0.62 },
    veyron:     { main: '/assets/audio/v8-engine.wav',      sub: '/assets/audio/rally-engine-1.wav', subMix: 0.34, idle: '/assets/audio/idle-4.wav', start: '/assets/audio/engine-start-4.wav', rev: '/assets/audio/engine-rev-1.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 0.94, pitchBase: 0.72, pitchSpan: 1.38, filterMul: 1.18, backfireRate: 0.92, idleGainMul: 1.22, turboVol: 0.56 },
    aventador:  { main: '/assets/audio/rally-engine-1.wav', sub: '/assets/audio/v8-engine.wav',      subMix: 0.24, idle: '/assets/audio/idle-2.wav', start: '/assets/audio/engine-start-2.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.18, pitchBase: 0.92, pitchSpan: 1.44, filterMul: 1.32, backfireRate: 1.22, idleGainMul: 1.02, turboVol: 0.14 },
    ferrari:    { main: '/assets/audio/rally-engine-1.wav', sub: '/assets/audio/sedan-engine.ogg',   subMix: 0.26, idle: '/assets/audio/idle-1.wav', start: '/assets/audio/engine-start-1.wav', rev: '/assets/audio/engine-rev-1.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.24, pitchBase: 0.94, pitchSpan: 1.36, filterMul: 1.28, backfireRate: 1.18, idleGainMul: 0.95, turboVol: 0.36 },
    r8:         { main: '/assets/audio/v8-engine.wav',      sub: '/assets/audio/rally-engine-1.wav', subMix: 0.32, idle: '/assets/audio/idle-2.wav', start: '/assets/audio/engine-start-2.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.08, pitchBase: 0.84, pitchSpan: 1.28, filterMul: 1.16, backfireRate: 1.12, idleGainMul: 1.05, turboVol: 0.18 },
    supra:      { main: '/assets/audio/rally-engine-2.wav', sub: '/assets/audio/sedan-engine.ogg',   subMix: 0.20, idle: '/assets/audio/idle-3.wav', start: '/assets/audio/engine-start-3.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn.wav',   hornRate: 1.02, pitchBase: 0.80, pitchSpan: 1.26, filterMul: 1.04, backfireRate: 1.08, idleGainMul: 1.04, turboVol: 0.58 },
    skyline:    { main: '/assets/audio/rally-engine-2.wav', sub: '/assets/audio/idle-1.wav',         subMix: 0.18, idle: '/assets/audio/idle-1.wav', start: '/assets/audio/engine-start-1.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 1.10, pitchBase: 0.86, pitchSpan: 1.28, filterMul: 1.10, backfireRate: 1.14, idleGainMul: 0.98, turboVol: 0.50 },
    challenger: { main: '/assets/audio/v8-engine.wav',      sub: '/assets/audio/truck-engine.ogg',   subMix: 0.28, idle: '/assets/audio/idle-4.wav', start: '/assets/audio/engine-start-4.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 0.78, pitchBase: 0.62, pitchSpan: 0.96, filterMul: 0.78, backfireRate: 0.76, idleGainMul: 1.32, turboVol: 0.34 },
    nano:       { main: '/assets/audio/sedan-engine.ogg',   sub: '/assets/audio/idle-1.wav',         subMix: 0.10, idle: '/assets/audio/idle-1.wav', start: '/assets/audio/engine-start-1.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 1.48, pitchBase: 1.22, pitchSpan: 1.35, filterMul: 1.30, backfireRate: 1.45, idleGainMul: 0.78, turboVol: 0.05 },
    cybertruck: { isEV: true, main: null, sub: null, subMix: 0, idle: null, start: null, rev: null, horn: '/assets/audio/car-horn.wav', hornRate: 0.80, pitchBase: 1.0, pitchSpan: 1.0, filterMul: 1.0, backfireRate: 0, idleGainMul: 0.0, turboVol: 0.0 },
    sports:     { main: '/assets/audio/sedan-engine.ogg',   sub: '/assets/audio/idle-1.wav',         subMix: 0.12, idle: '/assets/audio/idle-1.wav', start: '/assets/audio/engine-start-1.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 1.00, pitchBase: 0.82, pitchSpan: 1.14, filterMul: 1.02, backfireRate: 1.00, idleGainMul: 1.00, turboVol: 0.32 },
    supercar:   { main: '/assets/audio/rally-engine-1.wav', sub: '/assets/audio/v8-engine.wav',      subMix: 0.24, idle: '/assets/audio/idle-2.wav', start: '/assets/audio/engine-start-2.wav', rev: '/assets/audio/engine-rev-1.wav', horn: '/assets/audio/car-horn-2.wav', hornRate: 1.12, pitchBase: 0.85, pitchSpan: 1.26, filterMul: 1.15, backfireRate: 1.10, idleGainMul: 0.95, turboVol: 0.40 },
    drift:      { main: '/assets/audio/rally-engine-2.wav', sub: '/assets/audio/sedan-engine.ogg',   subMix: 0.18, idle: '/assets/audio/idle-3.wav', start: '/assets/audio/engine-start-3.wav', rev: '/assets/audio/engine-rev-2.wav', horn: '/assets/audio/car-horn.wav',   hornRate: 0.96, pitchBase: 0.78, pitchSpan: 1.18, filterMul: 1.00, backfireRate: 1.04, idleGainMul: 1.00, turboVol: 0.42 },
    muscle:     { main: '/assets/audio/v8-engine.wav',      sub: '/assets/audio/truck-engine.ogg',   subMix: 0.24, idle: '/assets/audio/idle-4.wav', start: '/assets/audio/engine-start-4.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 0.82, pitchBase: 0.68, pitchSpan: 1.02, filterMul: 0.84, backfireRate: 0.84, idleGainMul: 1.24, turboVol: 0.26 },
    offroad:    { main: '/assets/audio/truck-engine.ogg',   sub: '/assets/audio/idle-3.wav',         subMix: 0.16, idle: '/assets/audio/idle-3.wav', start: '/assets/audio/engine-start-3.wav', rev: '/assets/audio/rev-quick.wav',    horn: '/assets/audio/car-horn.wav',   hornRate: 0.76, pitchBase: 0.74, pitchSpan: 1.00, filterMul: 0.82, backfireRate: 0.86, idleGainMul: 1.18, turboVol: 0.24 }
  };
  const getProfile = (t) => ENGINE_PROFILES[t] || ENGINE_PROFILES.bmw;
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  let muted = false;
  let started = false;
  let disposed = false;
  let active = opts.startIdle !== false;
  let curType = initialType;
  let bus = null;
  let engineFilter = null;
  let limiterNodes = null;
  let evNodes = null;
  let gearRpmSmoothed = 0.25;
  let prevGear = 0;
  let wasDrifting = false;
  let wasThrottleHigh = false;
  const timers = new Set();
  const cooldowns = new Map();

  // Loop channels (Web Audio AudioBufferSourceNode + GainNode)
  const loops = {
    idle:    { src: null, gain: null, url: '', gen: 0 },
    eng:     { src: null, gain: null, url: '', gen: 0 },
    engSub:  { src: null, gain: null, url: '', gen: 0 },
    drift:   { src: null, gain: null, url: '', gen: 0 },
    screech: { src: null, gain: null, url: '', gen: 0 },
    gravel:  { src: null, gain: null, url: '', gen: 0 },
    road:    { src: null, gain: null, url: '', gen: 0 },
    garage:  { src: null, gain: null, url: '', gen: 0 }
  };

  function ensureBus() {
    const ac = ensureAudio();
    if (!ac) return null;
    if (!bus) {
      bus = ac.createGain();
      bus.gain.value = muted ? 0 : (0.86 * getEffectiveSfxGain());
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.knee.value = 14;
      comp.ratio.value = 4;
      bus.connect(comp);
      comp.connect(ac.destination);

      engineFilter = ac.createBiquadFilter();
      engineFilter.type = 'lowpass';
      engineFilter.frequency.value = 1400;
      engineFilter.Q.value = 1.4;

      const limGain = ac.createGain();
      limGain.gain.value = 1.0;
      const limOsc = ac.createOscillator();
      limOsc.type = 'square';
      limOsc.frequency.value = 13.5;
      const limDepth = ac.createGain();
      limDepth.gain.value = 0.0;
      limOsc.connect(limDepth);
      limDepth.connect(limGain.gain);
      limOsc.start();
      engineFilter.connect(limGain);
      limGain.connect(bus);
      limiterNodes = { gain: limGain, osc: limOsc, depth: limDepth };
    }
    return ac;
  }

  function stopSlot(slotKey) {
    const st = loops[slotKey];
    if (!st) return;
    st.gen++;
    if (st.src) {
      try { st.src.stop(); st.src.disconnect(); } catch {}
      st.src = null;
    }
  }

  function startSlot(slotKey, url, { trimInterior = false, destFilter = false } = {}) {
    const st = loops[slotKey];
    if (!st || disposed) return;
    if (st.src && st.url === url) return;
    stopSlot(slotKey);
    st.url = url;
    if (!url || !started) return;
    const ac = ensureBus();
    if (!ac) return;
    if (!st.gain) {
      st.gain = ac.createGain();
      st.gain.gain.value = 0;
      st.gain.connect(destFilter && engineFilter ? engineFilter : bus);
    }
    const gen = st.gen;
    loadAudioBuffer(ac, url).then((buf) => {
      if (disposed || !buf || st.gen !== gen) return;
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      if (trimInterior && buf.duration > 2.2) {
        src.loopStart = 0.25;
        src.loopEnd = buf.duration - 0.45;
      }
      src.connect(st.gain);
      src.start(ac.currentTime, trimInterior && buf.duration > 2.2 ? 0.25 : 0);
      st.src = src;
    });
  }

  function canPlay(key, minMs) {
    const now = performance.now();
    const prev = cooldowns.get(key) || 0;
    if (now - prev < minMs) return false;
    cooldowns.set(key, now);
    return true;
  }

  function scheduleTimer(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function playOneShot(url, { vol = 0.45, rate = 1.0, maxDur = null, fadeOut = 0.045, delay = 0, reverb = false } = {}) {
    if (muted || disposed || !url) return;
    unlock();
    const ac = ensureBus();
    if (!ac) return;
    loadAudioBuffer(ac, url).then((buf) => {
      if (disposed || !buf || muted) return;
      const src = ac.createBufferSource();
      const g = ac.createGain();
      src.buffer = buf;
      src.playbackRate.value = Math.max(0.4, Math.min(2.2, rate));
      const playDur = maxDur ? Math.min(buf.duration / src.playbackRate.value, maxDur) : (buf.duration / src.playbackRate.value);
      const t0 = ac.currentTime + delay;
      const safeVol = Math.max(0.001, vol);
      g.gain.setValueAtTime(safeVol, t0);
      if (playDur > fadeOut * 1.4) {
        g.gain.setValueAtTime(safeVol, Math.max(t0, t0 + playDur - fadeOut));
        g.gain.exponentialRampToValueAtTime(0.001, t0 + playDur);
      }
      src.connect(g);
      g.connect(reverb && _out ? _out : bus);
      src.start(t0);
      src.stop(t0 + playDur + 0.03);
    });
  }

  function ensureEngineLoops() {
    if (!started || !active || disposed) return;
    const p = getProfile(curType);
    startSlot('idle', p.idle, { trimInterior: false, destFilter: false });
    startSlot('eng', p.main, { trimInterior: true, destFilter: true });
    startSlot('engSub', p.sub, { trimInterior: true, destFilter: true });
    startSlot('drift', '/assets/audio/drift-loop.wav');
    startSlot('screech', '/assets/audio/tire-screech-loop.wav');
    startSlot('gravel', '/assets/audio/gravel-loop.wav');
    startSlot('road', '/assets/audio/wet-road-loop.wav');
    startSlot('garage', '/assets/audio/garage-ambience-loop.wav');
  }

  const unsubVol = onAudioVolumeChange(() => {
    const ac = _ac;
    if (ac && bus) bus.gain.setTargetAtTime(muted ? 0 : (0.86 * getEffectiveSfxGain()), ac.currentTime, 0.03);
  });

  const unlock = () => {
    const ac = ensureBus();
    if (!ac || disposed) return;
    if (!started) {
      started = true;
      ensureEngineLoops();
    }
  };
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });

  return {
    setCar(type) {
      if (type === curType) return;
      curType = type;
      const p = getProfile(curType);
      if (started && active) {
        startSlot('idle', p.idle, { trimInterior: false, destFilter: false });
        startSlot('eng', p.main, { trimInterior: true, destFilter: true });
        startSlot('engSub', p.sub, { trimInterior: true, destFilter: true });
      }
    },
    setActive(flag) {
      active = Boolean(flag);
      if (!active) {
        Object.keys(loops).forEach(stopSlot);
        if (evNodes && _ac) evNodes.gain.gain.setTargetAtTime(0, _ac.currentTime, 0.04);
      } else if (started) {
        ensureEngineLoops();
      }
    },
    setMuted(m) {
      muted = Boolean(m);
      const ac = ensureBus();
      if (ac && bus) bus.gain.setTargetAtTime(muted ? 0 : (0.86 * getEffectiveSfxGain()), ac.currentTime, 0.03);
      if (!muted) unlock();
    },
    playStart(type = curType) {
      const p = getProfile(type);
      if (p.isEV) {
        if (!canPlay('start', 450)) return;
        const ac = ensureBus();
        if (!ac || muted) return;
        const osc = ac.createOscillator(), g = ac.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(160, ac.currentTime);
        osc.frequency.exponentialRampToValueAtTime(260, ac.currentTime + 0.18);
        g.gain.setValueAtTime(0.0005, ac.currentTime);
        g.gain.linearRampToValueAtTime(0.015, ac.currentTime + 0.05);
        g.gain.exponentialRampToValueAtTime(0.0005, ac.currentTime + 0.24);
        osc.connect(g); g.connect(bus);
        osc.start(); osc.stop(ac.currentTime + 0.26);
        return;
      }
      if (!canPlay('start', 450)) return;
      playOneShot('/assets/audio/ignition-key-turn.wav', { vol: 0.34 });
      scheduleTimer(() => {
        playOneShot(p.start, { vol: 0.42, fadeOut: 0.08 });
      }, 145);
    },
    playDoorClose() {
      if (!canPlay('door', 250)) return;
      playOneShot('/assets/audio/car-door-close.wav', { vol: 0.46 });
    },
    playGarageEnter() {
      if (!canPlay('garage_door', 650)) return;
      playOneShot('/assets/audio/garage-roller-door.wav', { vol: 0.36, fadeOut: 0.09, reverb: true });
    },
    playRev() {
      if (!canPlay('rev', 420)) return;
      const p = getProfile(curType);
      if (p.isEV) {
        const ac = ensureBus();
        if (!ac || muted) return;
        const osc = ac.createOscillator(), g = ac.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(110, ac.currentTime);
        osc.frequency.exponentialRampToValueAtTime(220, ac.currentTime + 0.20);
        osc.frequency.exponentialRampToValueAtTime(100, ac.currentTime + 0.38);
        g.gain.setValueAtTime(0.0005, ac.currentTime);
        g.gain.linearRampToValueAtTime(0.01, ac.currentTime + 0.08);
        g.gain.exponentialRampToValueAtTime(0.0005, ac.currentTime + 0.40);
        osc.connect(g); g.connect(bus);
        osc.start(); osc.stop(ac.currentTime + 0.42);
        return;
      }
      playOneShot(p.rev, { vol: 0.38, rate: 0.96 + Math.random() * 0.08, fadeOut: 0.08 });
    },
    playBoost() {
      if (!canPlay('boost', 700)) return;
      const p = getProfile(curType);
      playOneShot('/assets/audio/nitro-boost.mp3', { vol: p.isEV ? 0.09 : 0.56, maxDur: 0.78, fadeOut: 0.14 });
      if (!p.isEV) {
        scheduleTimer(() => {
          if (!muted) playOneShot(pick(['/assets/audio/backfire-1.wav', '/assets/audio/backfire-2.wav']), { vol: 0.32, fadeOut: 0.06 });
        }, 65);
      }
    },
    playTurboFlutter() {
      if (!canPlay('bov', 900)) return;
      const p = getProfile(curType);
      playOneShot(pick(['/assets/audio/turbo-bov-1.wav', '/assets/audio/turbo-bov-2.wav']), {
        vol: p.turboVol || 0.36,
        rate: curType === 'bmwm4' ? 1.06 : 0.96,
        fadeOut: 0.05
      });
    },
    playHandbrake() {
      if (!canPlay('handbrake', 320)) return;
      playOneShot('/assets/audio/handbrake.wav', { vol: 0.34, fadeOut: 0.04 });
    },
    playBrakeSqueal() {
      if (!canPlay('brakes', 850)) return;
      playOneShot(pick(['/assets/audio/brake-squeal.wav', '/assets/audio/tire-screech-short.wav']), { vol: 0.24, maxDur: 0.55, fadeOut: 0.08 });
    },
    playHorn() {
      if (!canPlay('horn', 380)) return;
      const p = getProfile(curType);
      playOneShot(p.horn || '/assets/audio/car-horn.wav', { vol: 0.42, rate: p.hornRate || 1.0, fadeOut: 0.04 });
    },
    playCollision(intensity = 0.5, kind = 'wall') {
      const i = Math.max(0.1, Math.min(1, intensity));
      if (kind === 'landing') {
        if (!canPlay('land', 320)) return;
        playOneShot('/assets/audio/tire-impact-1.wav', { vol: 0.25 + i * 0.28, rate: 0.94 + Math.random() * 0.12, fadeOut: 0.06 });
        return;
      }
      if (kind === 'heavy' || i > 0.72) {
        if (!canPlay('crash', 520)) return;
        playOneShot(pick(['/assets/audio/collision-heavy.wav', '/assets/audio/car-crash-1.wav']), { vol: 0.42 + i * 0.22, maxDur: 0.95, fadeOut: 0.10 });
        return;
      }
      if (kind === 'scrape') {
        if (!canPlay('scrape', 360)) return;
        playOneShot('/assets/audio/metal-scrape-1.wav', { vol: 0.20 + i * 0.22, maxDur: 0.52, rate: 0.92 + Math.random() * 0.16, fadeOut: 0.08 });
        return;
      }
      if (!canPlay('bumper', 320)) return;
      playOneShot(pick(['/assets/audio/bumper-impact-1.wav', '/assets/audio/bumper-impact-2.wav']), { vol: 0.26 + i * 0.24, fadeOut: 0.06 });
    },
    playCountdown(isGo = false) {
      playOneShot(isGo ? '/assets/audio/countdown-go.wav' : '/assets/audio/countdown-beep.wav', {
        vol: isGo ? 0.52 : 0.42,
        reverb: true
      });
    },
    playUnlock() {
      if (!canPlay('unlock', 180)) return;
      playOneShot('/assets/audio/vehicle-unlock.wav', { vol: 0.34, reverb: true });
    },
    playCheckpoint() {
      mvSfx.pop();
      playOneShot('/assets/audio/vehicle-unlock.wav', { vol: 0.22, rate: 1.18, reverb: true });
    },
    playLap(isFinal = false) {
      mvSfx.bell();
      playOneShot('/assets/audio/crowd-trackside.wav', {
        vol: isFinal ? 0.40 : 0.22,
        maxDur: isFinal ? 3.2 : 1.6,
        fadeOut: 0.45,
        reverb: true
      });
      if (isFinal) mvSfx.cheer();
    },
    playPositionLost() {
      if (!canPlay('poslost', 350)) return;
      playOneShot('/assets/audio/position-lost.wav', { vol: 0.36 });
    },
    update(speedRatio, isDrifting, telemetry = {}) {
      if (!started || !active || disposed) return;
      const ac = ensureBus();
      if (!ac) return;
      const t = ac.currentTime;
      const r = Math.max(0, Math.min(1.35, Math.abs(speedRatio)));
      const throttle = typeof telemetry.throttle === 'number' ? telemetry.throttle : (r > 0.12 ? 0.6 : 0);
      const nitro = Boolean(telemetry.nitro);
      const grounded = telemetry.grounded !== false;
      const surface = telemetry.surface || 'asphalt';
      const garage = Boolean(telemetry.garage);
      const gear = typeof telemetry.gear === 'number' ? telemetry.gear : (r > 0.04 ? Math.min(6, Math.max(1, Math.floor(r * 5.8) + 1)) : 0);

      // Compute engine RPM curve (prefer actual physics rpmRatio when provided)
      const hasPhysRpm = typeof telemetry.rpmRatio === 'number' && Number.isFinite(telemetry.rpmRatio);
      let targetRpm;
      if (hasPhysRpm) {
        targetRpm = Math.max(0.08, Math.min(1.06, telemetry.rpmRatio));
      } else if (garage || gear <= 0) {
        targetRpm = garage ? (0.08 + r * 0.88) : 0.08;
      } else {
        const band = ((Math.min(1.05, r) * 5.2) % 1);
        targetRpm = Math.min(1.08, 0.26 + band * 0.68 + (nitro ? 0.14 : 0));
      }
      gearRpmSmoothed += (targetRpm - gearRpmSmoothed) * (hasPhysRpm ? 0.35 : 0.22);

      const p = getProfile(curType);
      if (p.isEV) {
        // Quiet, futuristic electric motor whine (no exhaust rumble, no shift pops, no turbo flutter)
        if (!evNodes) {
          const osc1 = ac.createOscillator();
          const osc2 = ac.createOscillator();
          const flt = ac.createBiquadFilter();
          const gain = ac.createGain();
          osc1.type = 'sine';
          osc2.type = 'sine';
          flt.type = 'lowpass';
          flt.frequency.value = 340;
          gain.gain.value = 0;
          osc1.connect(flt); osc2.connect(flt); flt.connect(gain); gain.connect(bus);
          osc1.start(); osc2.start();
          evNodes = { osc1, osc2, flt, gain };
        }
        const th = Math.max(0, throttle);
        const fBase = garage ? (70 + r * 95) : (65 + r * 155 + (nitro ? 35 : 0));
        evNodes.osc1.frequency.setTargetAtTime(fBase, t, 0.08);
        evNodes.osc2.frequency.setTargetAtTime(fBase * 1.25, t, 0.08);
        evNodes.flt.frequency.setTargetAtTime(260 + r * 180 + th * 60, t, 0.08);
        const evVol = garage ? (r > 0.15 ? 0.004 * r : 0.0) : Math.min(0.012, r * 0.007 + th * 0.004 + (nitro ? 0.003 : 0));
        evNodes.gain.gain.setTargetAtTime(evVol, t, 0.08);
        if (loops.idle.gain) loops.idle.gain.gain.setTargetAtTime(0, t, 0.05);
        if (loops.eng.gain) loops.eng.gain.gain.setTargetAtTime(0, t, 0.05);
        if (loops.engSub.gain) loops.engSub.gain.gain.setTargetAtTime(0, t, 0.05);
      } else {
        if (evNodes) evNodes.gain.gain.setTargetAtTime(0, t, 0.05);
        const revLimiter = Boolean(telemetry.revLimiter) && !garage && throttle > 0.15;
        const revMix = Math.max(r, Math.max(0, (gearRpmSmoothed - 0.14) / 0.86));
        // Gear shift exhaust pop / downshift rev-blip
        if (!garage && prevGear !== gear) {
          if (gear > prevGear && prevGear > 0 && throttle > 0.15 && canPlay('shiftpop', 550)) {
            playOneShot(pick(['/assets/audio/backfire-1.wav', '/assets/audio/backfire-2.wav', '/assets/audio/backfire-3.wav']), {
              vol: 0.18 + (nitro ? 0.12 : 0),
              maxDur: 0.42,
              rate: (p.backfireRate || 1.0) + gear * 0.03,
              fadeOut: 0.07
            });
          } else if (gear < prevGear && gear > 0 && r > 0.25 && throttle < -0.1 && canPlay('downblip', 500)) {
            playOneShot(p.rev || '/assets/audio/rev-quick.wav', { vol: 0.16, maxDur: 0.35, rate: 1.05, fadeOut: 0.08 });
          }
          prevGear = gear;
        }

        // Rev-limiter "rata-tata-tata" fuel-cut stutter + rapid crisp pops
        if (limiterNodes) {
          if (revLimiter) {
            limiterNodes.gain.gain.setTargetAtTime(0.58, t, 0.014);
            limiterNodes.depth.gain.setTargetAtTime(0.42, t, 0.014);
            if (canPlay('revlim_pop', 72)) {
              playOneShot(pick(['/assets/audio/backfire-1.wav', '/assets/audio/backfire-2.wav', '/assets/audio/backfire-3.wav']), {
                vol: 0.16,
                maxDur: 0.072,
                rate: (p.backfireRate || 1.0) * 1.18,
                fadeOut: 0.024
              });
            }
          } else {
            limiterNodes.gain.gain.setTargetAtTime(1.0, t, 0.024);
            limiterNodes.depth.gain.setTargetAtTime(0.0, t, 0.024);
          }
        }

        // Turbo BOV blow-off flutter on sharp throttle lift-off from high RPM
        if (!garage && wasThrottleHigh && throttle < 0.05 && (r > 0.62 || (gear === 0 && gearRpmSmoothed > 0.68)) && (p.turboVol || 0) >= 0.34) {
          this.playTurboFlutter();
        }
        wasThrottleHigh = throttle > 0.7;
        wasDrifting = Boolean(isDrifting);

        if (loops.idle.src && loops.idle.gain) {
          const idleV = (garage ? Math.max(0.05, 0.22 - revMix * 0.14) : Math.max(0.02, 0.22 - revMix * 0.20)) * (p.idleGainMul || 1.0);
          loops.idle.gain.gain.setTargetAtTime(idleV, t, 0.06);
          try { loops.idle.src.playbackRate.setTargetAtTime(garage ? (0.95 + gearRpmSmoothed * 0.45) : (0.95 + revMix * 0.28), t, 0.06); } catch {}
        }
        if (loops.eng.src && loops.eng.gain) {
          const rate = p.pitchBase + gearRpmSmoothed * p.pitchSpan * (hasPhysRpm ? 0.94 : 0.65) + (hasPhysRpm ? 0 : r * p.pitchSpan * 0.32) + (nitro ? 0.08 : 0);
          const engV = garage
            ? (0.06 + revMix * 0.28)
            : (gear === 0
                ? (0.05 + Math.max(0, throttle) * 0.17 + revMix * 0.20)
                : (0.06 + (throttle > 0 ? 0.22 : 0.10) + gearRpmSmoothed * 0.14 + (nitro ? 0.05 : 0)));
          try { loops.eng.src.playbackRate.setTargetAtTime(Math.max(0.58, Math.min(2.35, rate)), t, 0.045); } catch {}
          loops.eng.gain.gain.setTargetAtTime(Math.min(0.42, engV), t, 0.05);
          if (loops.engSub.src && loops.engSub.gain) {
            const subRate = Math.max(0.65, Math.min(2.2, rate * (curType === 'amg2020' ? 1.15 : 0.96)));
            try { loops.engSub.src.playbackRate.setTargetAtTime(subRate, t, 0.05); } catch {}
            loops.engSub.gain.gain.setTargetAtTime(Math.min(0.24, engV * (p.subMix || 0.18)), t, 0.05);
          }
          if (engineFilter) {
            const cutoff = (720 + Math.max(0, throttle) * 1800 + gearRpmSmoothed * 1700 + (nitro ? 950 : 0)) * (p.filterMul || 1.0);
            engineFilter.frequency.setTargetAtTime(Math.min(7200, Math.max(420, cutoff)), t, 0.05);
          }
        }
      }
      // Mix of classic tire screech loop + smooth drift loop (without ratchet clicks), weighted by surface
      if (loops.drift.gain) {
        const driftBase = (grounded && isDrifting) ? (surface === 'gravel' ? Math.min(0.24, 0.10 + r * 0.16) : Math.min(0.18, 0.08 + r * 0.12)) : 0;
        loops.drift.gain.gain.setTargetAtTime(driftBase, t, 0.045);
      }
      if (loops.screech.gain) {
        const screechBase = (grounded && isDrifting) ? (surface === 'gravel' ? Math.min(0.12, 0.05 + r * 0.07) : Math.min(0.35, 0.18 + r * 0.19)) : 0;
        loops.screech.gain.gain.setTargetAtTime(screechBase, t, 0.04);
        if (loops.screech.src) {
          try { loops.screech.src.playbackRate.setTargetAtTime(0.92 + r * 0.24, t, 0.06); } catch {}
        }
      }
      if (loops.gravel.gain) {
        const gravV = (grounded && surface === 'gravel' && r > 0.05 && !garage) ? Math.min(0.28, r * 0.30) : 0;
        loops.gravel.gain.gain.setTargetAtTime(gravV, t, 0.06);
      }
      if (loops.road.gain) {
        const roadV = (grounded && surface === 'asphalt' && r > 0.08 && !garage) ? Math.min(0.16, r * 0.15) : 0;
        loops.road.gain.gain.setTargetAtTime(roadV, t, 0.06);
      }
      if (loops.garage.gain) {
        loops.garage.gain.gain.setTargetAtTime(garage ? 0.15 : 0, t, 0.12);
      }
    },
    dispose() {
      disposed = true;
      unsubVol();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      timers.forEach((id) => clearTimeout(id));
      timers.clear();
      Object.keys(loops).forEach(stopSlot);
      if (evNodes) {
        try { evNodes.osc1.stop(); evNodes.osc1.disconnect(); } catch {}
        try { evNodes.osc2.stop(); evNodes.osc2.disconnect(); } catch {}
        try { evNodes.flt.disconnect(); evNodes.gain.disconnect(); } catch {}
        evNodes = null;
      }
      if (limiterNodes) {
        try { limiterNodes.osc.stop(); limiterNodes.osc.disconnect(); } catch {}
        try { limiterNodes.depth.disconnect(); limiterNodes.gain.disconnect(); } catch {}
        limiterNodes = null;
      }
      if (bus) { try { bus.disconnect(); } catch {} bus = null; }
    }
  };
}

/* =====================================================================
   Renderer, Sky & Lighting
   ===================================================================== */
export function createRenderer(container, quality = 'medium') {
  const cfg = QUALITY_PRESETS[quality] || QUALITY_PRESETS.medium;
  const renderer = new THREE.WebGLRenderer({ antialias: cfg.aa, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, cfg.dpr));
  const initW = container.clientWidth || window.innerWidth || 800;
  const initH = container.clientHeight || window.innerHeight || 500;
  renderer.setSize(initW, initH);
  renderer.shadowMap.enabled = cfg.shadows;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  const onResize = () => {
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    if (w > 0 && h > 0) renderer.setSize(w, h);
  };
  window.addEventListener('resize', onResize);
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
  if (ro) ro.observe(container);
  requestAnimationFrame(onResize);

  return {
    renderer,
    cfg,
    dispose() {
      window.removeEventListener('resize', onResize);
      if (ro) ro.disconnect();
      renderer.dispose();
      renderer.domElement.remove();
    }
  };
}

export function createSkyAndLights(scene, quality = 'medium', opts = {}) {
  const cfg = QUALITY_PRESETS[quality] || QUALITY_PRESETS.medium;
  const skyColor = opts.skyColor || 0x1a2b4c;
  const fogColor = opts.fogColor || skyColor;
  scene.background = new THREE.Color(skyColor);
  scene.fog = new THREE.FogExp2(fogColor, opts.fogDensity || 0.0042);

  const hemi = new THREE.HemisphereLight(opts.hemiSky || 0xbcd4ff, opts.hemiGround || 0x3b2d4a, 1.15);
  scene.add(hemi);

  const amb = new THREE.AmbientLight(0xffffff, 0.28);
  scene.add(amb);

  const sun = new THREE.DirectionalLight(opts.sunColor || 0xfff1d6, opts.sunInt || 1.65);
  sun.position.set(45, 70, 38);
  if (cfg.shadows) {
    sun.castShadow = true;
    sun.shadow.mapSize.set(cfg.shadowSize, cfg.shadowSize);
    sun.shadow.camera.near = 5;
    sun.shadow.camera.far = 200;
    const d = 65;
    sun.shadow.camera.left = -d; sun.shadow.camera.right = d;
    sun.shadow.camera.top = d; sun.shadow.camera.bottom = -d;
    sun.shadow.bias = -0.0004;
  }
  scene.add(sun);

  const orb = new THREE.Mesh(
    new THREE.SphereGeometry(5.5, 16, 16),
    new THREE.MeshBasicMaterial({ color: opts.sunOrbColor || 0xfff3c4, fog: false })
  );
  orb.position.set(90, 95, -80);
  scene.add(orb);

  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTex(), color: 0xfde68a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false
  }));
  halo.scale.set(34, 34, 1);
  orb.add(halo);

  return { hemi, sun, amb, orb };
}

export function createAmbientMotes(scene, count = 70, spread = 75) {
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    arr[i * 3] = (Math.random() - 0.5) * spread * 2;
    arr[i * 3 + 1] = 0.8 + Math.random() * 10;
    arr[i * 3 + 2] = (Math.random() - 0.5) * spread * 2;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  const pts = new THREE.Points(geo, new THREE.PointsMaterial({
    size: 0.55, map: glowTex(), color: 0xfde68a, transparent: true,
    blending: THREE.AdditiveBlending, depthWrite: false
  }));
  scene.add(pts);
  return (t, dt) => {
    for (let i = 0; i < count; i++) {
      arr[i * 3] += Math.sin(t * 0.7 + i) * dt * 0.45;
      arr[i * 3 + 1] += Math.cos(t * 0.9 + i * 1.7) * dt * 0.25;
      arr[i * 3 + 2] += Math.cos(t * 0.6 + i * 2.1) * dt * 0.45;
    }
    geo.attributes.position.needsUpdate = true;
  };
}

export function makeNameSprite(text, color = '#ffffff') {
  const canvas = document.createElement('canvas');
  canvas.width = 280; canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgba(14, 12, 28, 0.82)';
  ctx.beginPath(); ctx.roundRect(12, 10, 256, 44, 22); ctx.fill();
  ctx.strokeStyle = 'rgba(245, 185, 74, 0.7)'; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = color;
  ctx.font = 'bold 22px system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(String(text || 'Player').slice(0, 18), 140, 32);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(2.5, 0.58, 1);
  sprite.position.y = 2.6;
  return sprite;
}

/* =====================================================================
   5 Detailed 3D Vehicle Models (Sports, Supercar, Drift, Muscle, Off-Road)
   ===================================================================== */
// Shared GLB car registry so preloading, garage, homepage, and race share GLB_CACHE
export const GLB_CARS = {
  bmw:        { url: '/assets/racing/cars/bmw_m3_gt2.glb',           length: 4.65, rotY: 0 },
  bmwm4:      { url: '/assets/racing/cars/bmw_m4_gt3.glb',           length: 4.65, rotY: 0 },
  amg2020:    { url: '/assets/racing/cars/mercedes_amg_gt3_2020.glb',length: 4.75, rotY: 0 },
  jesko:      { url: '/assets/racing/cars/koenigsegg_jesko.glb',   length: 4.61, rotY: 0 },
  veyron:     { url: '/assets/racing/cars/bugatti_veyron.glb',       length: 4.46, rotY: 0 },
  aventador:  { url: '/assets/racing/cars/lamborghini_aventador.glb',length: 4.78, rotY: 0 },
  ferrari:    { url: '/assets/racing/cars/ferrari_f8_tributo.glb',   length: 4.61, rotY: 0 },
  r8:         { url: '/assets/racing/cars/audi_r8_lbworks.glb',      length: 4.45, rotY: 0 },
  supra:      { url: '/assets/racing/cars/toyota_supra_tamon.glb',   length: 4.52, rotY: 0 },
  skyline:    { url: '/assets/racing/cars/nissan_skyline_r34.glb',   length: 4.60, rotY: 0 },
  challenger: { url: '/assets/racing/cars/dodge_challenger.glb',     length: 4.95, rotY: -Math.PI / 2 },
  nano:       { url: '/assets/racing/cars/tata_nano.glb',            length: 3.10, rotY: -Math.PI / 2 },
  cybertruck: { url: '/assets/racing/cars/cybertruck.glb',           length: 5.68, rotY: Math.PI / 2 },
  sports:     { url: '/assets/racing/cars/sedan-sports.glb',         length: 4.35, rotY: 0 },
  supercar:   { url: '/assets/racing/cars/race-future.glb',          length: 4.35, rotY: 0 },
  drift:      { url: '/assets/racing/cars/race.glb',                 length: 4.35, rotY: 0 },
  muscle:     { url: '/assets/racing/cars/hatchback-sports.glb',     length: 4.35, rotY: 0 },
  offroad:    { url: '/assets/racing/cars/suv-luxury.glb',           length: 4.35, rotY: 0 },
  f1red:      { url: '/assets/racing/cars/raceCarRed.glb',           length: 4.35, rotY: 0 },
  f1green:    { url: '/assets/racing/cars/raceCarGreen.glb',         length: 4.35, rotY: 0 },
  f1orange:   { url: '/assets/racing/cars/raceCarOrange.glb',        length: 4.35, rotY: 0 },
  f1white:    { url: '/assets/racing/cars/raceCarWhite.glb',         length: 4.35, rotY: 0 },
  police:     { url: '/assets/racing/cars/police.glb',               length: 4.35, rotY: 0 },
  taxi:       { url: '/assets/racing/cars/taxi.glb',                 length: 4.35, rotY: 0 },
  ambulance:  { url: '/assets/racing/cars/ambulance.glb',            length: 4.35, rotY: 0 },
  firetruck:  { url: '/assets/racing/cars/firetruck.glb',            length: 4.35, rotY: 0 },
  kart:       { url: '/assets/racing/cars/kart-oobi.glb',            length: 4.35, rotY: 0 },
  sedan:      { url: '/assets/racing/cars/sedan.glb',                length: 4.35, rotY: 0 },
  suv:        { url: '/assets/racing/cars/suv.glb',                  length: 4.35, rotY: 0 },
  van:        { url: '/assets/racing/cars/van.glb',                  length: 4.35, rotY: 0 },
  truck:      { url: '/assets/racing/cars/truck.glb',                length: 4.35, rotY: 0 }
};

export function preloadCarModel(carType) {
  const cfg = GLB_CARS[carType];
  if (!cfg) return Promise.resolve(null);
  return loadGlbModel(cfg.url, { targetLength: cfg.length, rotY: cfg.rotY || 0, groundY: true, ignoreGlowBounds: true }).catch(() => null);
}

export function buildVehicleMesh(carType = 'sports', paintHex, name = '') {
  const g = new THREE.Group();
  const bodyWrap = new THREE.Group();
  g.add(bodyWrap);

  const defaults = {
    bmw: 0x38bdf8,
    sports: 0xff4d6d,
    supercar: 0x38bdf8,
    drift: 0xa855f7,
    muscle: 0xf59e0b,
    offroad: 0x22c55e,
  };
  const col = paintHex || defaults[carType] || 0xff4d6d;
  const bodyMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.18, metalness: 0.68 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.35, metalness: 0.45 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x0b1220, roughness: 0.08, metalness: 0.92 });
  const chromeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.18, metalness: 0.92 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.55, metalness: 0.3 });

  const addBox = (w, h, d, mat, x, y, z, rx = 0, ry = 0, rz = 0, cast = true) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    if (rx) m.rotation.x = rx;
    if (ry) m.rotation.y = ry;
    if (rz) m.rotation.z = rz;
    m.castShadow = cast;
    bodyWrap.add(m);
    return m;
  };

  let wheelR = 0.36, wheelW = 0.30, bodyY = 0.56, wheelbase = 1.38, trackW = 1.02;

  // Front grille + rear bumper diffuser shared foundation
  const addCommonTrim = (width, baseY, frontZ, backZ) => {
    // Front air dam / splitter
    addBox(width + 0.06, 0.08, 0.38, accentMat, 0, baseY - 0.24, frontZ - 0.06, 0, 0, 0, false);
    addBox(width * 0.62, 0.16, 0.08, accentMat, 0, baseY - 0.08, frontZ + 0.02, 0, 0, 0, false);
    // Rear diffuser + twin chrome exhaust pipes
    addBox(width * 0.88, 0.14, 0.22, accentMat, 0, baseY - 0.20, backZ + 0.04, 0, 0, 0, false);
    [-width * 0.26, width * 0.26].forEach((ex) => {
      const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.075, 0.26, 10), chromeMat);
      pipe.rotation.x = Math.PI / 2;
      pipe.position.set(ex, baseY - 0.20, backZ - 0.08);
      bodyWrap.add(pipe);
    });
    // Side mirrors + side skirts
    [-width * 0.54, width * 0.54].forEach((mx) => {
      addBox(0.18, 0.10, 0.14, bodyMat, mx, baseY + 0.30, 0.62, 0, 0, 0, false);
      addBox(0.08, 0.10, 2.35, accentMat, mx * 0.94, baseY - 0.20, 0, 0, 0, 0, false);
    });
    // Wheel arch fenders
    [[-width * 0.49, 1.38], [width * 0.49, 1.38], [-width * 0.49, -1.38], [width * 0.49, -1.38]].forEach(([fx, fz]) => {
      addBox(0.12, 0.18, 0.88, accentMat, fx, baseY - 0.08, fz, 0, 0, 0, false);
    });
  };

  if (carType === 'supercar') {
    // Low wide wedge + aerodynamic hood + painted roof + rear GT wing
    wheelR = 0.37; wheelW = 0.34; bodyY = 0.46; trackW = 1.08;
    addBox(2.10, 0.36, 4.55, bodyMat, 0, 0.44, 0);
    // Sloped nose hood
    addBox(1.88, 0.22, 1.55, bodyMat, 0, 0.52, 1.48, 0.14);
    // Sculpted cockpit canopy + painted roof panel + side engine intakes
    addBox(1.48, 0.34, 1.75, glassMat, 0, 0.78, 0.08);
    addBox(1.36, 0.08, 1.15, bodyMat, 0, 0.97, -0.04);
    addBox(1.44, 0.06, 0.65, glassMat, 0, 0.82, 0.78, 0.48); // windshield
    addBox(1.42, 0.06, 0.90, glassMat, 0, 0.78, -0.95, -0.32); // rear engine louver
    [-0.98, 0.98].forEach((ix) => addBox(0.18, 0.24, 1.15, accentMat, ix, 0.54, -0.45));
    // Swan-neck carbon GT wing
    addBox(2.12, 0.07, 0.46, accentMat, 0, 1.04, -2.02, -0.08);
    [-0.62, 0.62].forEach((sx) => addBox(0.07, 0.38, 0.14, trimMat, sx, 0.82, -1.96));
    addCommonTrim(2.08, 0.48, 2.26, -2.26);
  } else if (carType === 'drift') {
    // JDM widebody tuner coupe + dual racing stripes + ducktail & high wing + neon underglow strip
    wheelR = 0.36; wheelW = 0.33; bodyY = 0.52; trackW = 1.06;
    addBox(2.04, 0.48, 4.35, bodyMat, 0, 0.50, 0);
    addBox(1.80, 0.20, 1.45, bodyMat, 0, 0.64, 1.38, 0.10);
    // Carbon hood vent + twin offset decals
    addBox(0.76, 0.04, 0.68, accentMat, 0, 0.76, 1.32, 0.10, 0, 0, false);
    addBox(0.24, 0.02, 4.36, new THREE.MeshBasicMaterial({ color: 0xf472b6 }), -0.34, 0.75, 0, 0, 0, 0, false);
    // Cabin + painted roof
    addBox(1.52, 0.42, 1.85, glassMat, 0, 0.92, -0.15);
    addBox(1.44, 0.08, 1.18, bodyMat, 0, 1.14, -0.22);
    addBox(1.46, 0.06, 0.62, glassMat, 0, 0.95, 0.64, 0.52);
    // Tall drift wing + underglow accent
    addBox(2.05, 0.07, 0.40, accentMat, 0, 1.22, -1.95, -0.12);
    [-0.74, 0.74].forEach((sx) => addBox(0.06, 0.48, 0.14, trimMat, sx, 0.96, -1.95));
    addBox(1.65, 0.03, 3.6, new THREE.MeshBasicMaterial({ color: 0xd946ef }), 0, 0.24, 0, 0, 0, 0, false);
    addCommonTrim(2.02, 0.52, 2.16, -2.16);
  } else if (carType === 'muscle') {
    // Classic V8 muscle fastback + chrome supercharger blower + racing stripes
    wheelR = 0.38; wheelW = 0.33; bodyY = 0.58; trackW = 1.04;
    addBox(1.98, 0.58, 4.45, bodyMat, 0, 0.58, 0);
    addBox(1.88, 0.22, 1.55, bodyMat, 0, 0.80, 1.38, 0.04);
    addBox(1.58, 0.46, 1.85, glassMat, 0, 1.06, -0.28);
    addBox(1.52, 0.09, 1.15, bodyMat, 0, 1.30, -0.24);
    addBox(1.52, 0.06, 0.58, glassMat, 0, 1.06, 0.56, 0.45);
    // Twin white stripes
    [-0.28, 0.28].forEach((sx) => addBox(0.18, 0.02, 4.46, chromeMat, sx, 0.89, 0, 0, 0, 0, false));
    // Chrome supercharger blower scoop
    addBox(0.54, 0.26, 0.74, chromeMat, 0, 1.00, 1.24);
    addBox(0.46, 0.12, 0.14, accentMat, 0, 1.04, 1.60, 0, 0, 0, false);
    // Ducktail spoiler
    addBox(1.92, 0.18, 0.24, trimMat, 0, 0.94, -2.12, -0.25);
    addCommonTrim(1.96, 0.58, 2.20, -2.20);
  } else if (carType === 'offroad') {
    // Lifted Rally / Baja Trophy 4x4 + roll cage + roof lightbar + spare tire
    wheelR = 0.47; wheelW = 0.38; bodyY = 0.82; trackW = 1.12;
    addBox(2.08, 0.68, 4.35, bodyMat, 0, 0.84, 0);
    addBox(1.96, 0.24, 1.35, bodyMat, 0, 1.08, 1.45, 0.08);
    addBox(1.80, 0.58, 2.35, glassMat, 0, 1.44, -0.30);
    addBox(1.76, 0.10, 2.10, bodyMat, 0, 1.75, -0.32);
    // Steel roof rack + 4 rally spotlights
    addBox(1.68, 0.08, 1.95, trimMat, 0, 1.84, -0.32);
    const ledMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });
    [-0.55, -0.18, 0.18, 0.55].forEach((lx) => addBox(0.22, 0.14, 0.12, ledMat, lx, 1.86, 0.68, 0, 0, 0, false));
    // Bullbar + rear spare wheel
    addBox(1.45, 0.28, 0.16, trimMat, 0, 0.78, 2.22);
    const spare = new THREE.Mesh(new THREE.CylinderGeometry(0.43, 0.43, 0.28, 16), new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.85 }));
    spare.rotation.x = Math.PI / 2; spare.position.set(0, 1.05, -2.26); bodyWrap.add(spare);
    addCommonTrim(2.04, 0.76, 2.16, -2.16);
  } else {
    // Sleek GT Sports Coupe (default)
    wheelR = 0.36; wheelW = 0.30; bodyY = 0.54; trackW = 1.02;
    addBox(1.92, 0.50, 4.25, bodyMat, 0, 0.54, 0);
    addBox(1.78, 0.20, 1.45, bodyMat, 0, 0.70, 1.32, 0.10);
    addBox(1.50, 0.44, 1.85, glassMat, 0, 0.98, -0.16);
    addBox(1.42, 0.08, 1.15, bodyMat, 0, 1.21, -0.22);
    addBox(1.44, 0.06, 0.60, glassMat, 0, 1.00, 0.62, 0.50);
    addBox(1.84, 0.09, 0.34, trimMat, 0, 0.96, -1.92, -0.06);
    [-0.62, 0.62].forEach((sx) => addBox(0.08, 0.20, 0.14, trimMat, sx, 0.84, -1.92));
    addCommonTrim(1.90, 0.54, 2.10, -2.10);
  }

  // Headlights & Brake lights
  const headMat = new THREE.MeshStandardMaterial({ color: 0xfef9c3, emissive: 0xfef08a, emissiveIntensity: 0.6 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xef4444, emissiveIntensity: 0.4 });
  const frontZ = carType === 'supercar' ? 2.26 : carType === 'muscle' ? 2.21 : 2.14;
  [-0.66, 0.66].forEach((lx) => {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.13, 0.08), headMat);
    hl.position.set(lx, bodyY + 0.02, frontZ); bodyWrap.add(hl);
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.40, 0.13, 0.08), tailMat);
    tl.position.set(lx, bodyY + 0.04, -frontZ); bodyWrap.add(tl);
  });

  // Wheels: keep wheels[i].children[0] as the spinning mesh/group for open-world & car-racing compatibility
  const wheels = [];
  const glbWheels = [];
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.85 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.88, roughness: 0.18 });
  const hubMat = new THREE.MeshStandardMaterial({ color: col, metalness: 0.7, roughness: 0.25 });
  [[-trackW, wheelR, wheelbase], [trackW, wheelR, wheelbase], [-trackW, wheelR, -wheelbase], [trackW, wheelR, -wheelbase]].forEach(([wx, wy, wz]) => {
    const pivot = new THREE.Group();
    pivot.position.set(wx, wy, wz);
    const spinGrp = new THREE.Group();
    const tire = new THREE.Mesh(new THREE.CylinderGeometry(wheelR, wheelR, wheelW, 18), tireMat);
    tire.rotation.z = Math.PI / 2; tire.castShadow = true; spinGrp.add(tire);
    const rim = new THREE.Mesh(new THREE.CylinderGeometry(wheelR * 0.62, wheelR * 0.62, wheelW + 0.02, 10), rimMat);
    rim.rotation.z = Math.PI / 2; spinGrp.add(rim);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(wheelR * 0.22, wheelR * 0.22, wheelW + 0.04, 10), hubMat);
    hub.rotation.z = Math.PI / 2; spinGrp.add(hub);
    pivot.add(spinGrp);
    g.add(pivot);
    wheels.push(pivot);
  });

  // Async upgrade to real GLB vehicle mesh while preserving wheels contract
  const glbCfg = GLB_CARS[carType];
  if (glbCfg) {
    loadGlbModel(glbCfg.url, { targetLength: glbCfg.length, rotY: glbCfg.rotY || 0, groundY: true, ignoreGlowBounds: true }).then((model) => {
      if (!g.parent) return; // unmounted
      bodyWrap.children.forEach((ch) => { ch.visible = false; });
      wheels.forEach((w) => { w.visible = false; });
      // Strip outlier planar light glow quads present in some GLTF exports (e.g. AMG GT3 z=+3.5m glow)
      model.traverse((o) => {
        if (/glows|flare/i.test(o.name || '')) o.visible = false;
      });
      bodyWrap.add(model);
      g.updateWorldMatrix(true, true);
      const invModelMat4 = new THREE.Matrix4().copy(model.matrixWorld).invert();
      const invAxis = (node, modelVec) => {
        const mInModel = new THREE.Matrix4().multiplyMatrices(invModelMat4, node.matrixWorld);
        return modelVec.clone().transformDirection(mInModel.invert()).normalize();
      };

      // Pair [spinNode, isFront, steerNode]
      const wheelSpecs = [
        [model.getObjectByName('bone_wheel_FL_rotation'), true, model.getObjectByName('bone_wheel_FL_steer')],
        [model.getObjectByName('bone_wheel_FR_rotation'), true, model.getObjectByName('bone_wheel_FR_steer')],
        [model.getObjectByName('bone_wheel_BL_rotation'), false, null],
        [model.getObjectByName('bone_wheel_BR_rotation'), false, null],
        [model.getObjectByName('3DWheel_Front_L'), true, null],
        [model.getObjectByName('3DWheel_Front_R'), true, null],
        [model.getObjectByName('3DWheel_Rear_L'), false, null],
        [model.getObjectByName('3DWheel_Rear_R'), false, null],
        [model.getObjectByName('Wheel_FL'), true, null],
        [model.getObjectByName('Wheel_FR'), true, null],
        [model.getObjectByName('Wheel_RL'), false, null],
        [model.getObjectByName('Wheel_RR'), false, null],
        [model.getObjectByName('Wheel_Front_L_32'), true, null],
        [model.getObjectByName('Wheel_Front_R_34'), true, null],
        [model.getObjectByName('Wheel_Rear_L_36'), false, null],
        [model.getObjectByName('Wheel_Rear_R_38'), false, null],
        [model.getObjectByName('bug_veyron_09_wheel_wheel_tire_'), null, null],
        [model.getObjectByName('bug_veyron_09_wheel_wheel_tire_001'), null, null],
        [model.getObjectByName('bug_veyron_09_wheel_wheel_tire_002'), null, null],
        [model.getObjectByName('bug_veyron_09_wheel_wheel_tire_003'), null, null],
        ...(carType === 'skyline' ? [
          [model.getObjectByName('Object_5'), null, null],
          [model.getObjectByName('Object_10'), null, null],
          [model.getObjectByName('Object_15'), null, null],
          [model.getObjectByName('Object_42'), null, null]
        ] : []),
        ...(carType === 'jesko' ? [
          ['jeskoLOD_A_TYRE_mm_tyre', 'jeskoLOD_A_WHEEL_mm_wheel', 'jeskoLOD_A_ROTOR_mm_rotor', true],
          ['LOD_A_TYRE_mm_tyre', 'LOD_A_WHEEL_mm_wheel', 'LOD_A_ROTOR_mm_rotor', true],
          ['LOD_A_TYRE_mm_tyre1', 'LOD_A_WHEEL_mm_wheel1', 'LOD_A_ROTOR_mm_rotor1', false],
          ['LOD_A_TYRE_mm_tyre2', 'LOD_A_WHEEL_mm_wheel2', 'LOD_A_ROTOR_mm_rotor2', false]
        ].map(([tName, wName, rName, isFront]) => {
          const tNode = model.getObjectByName(tName);
          if (!tNode || !tNode.parent) return [null, isFront, null];
          const tBox = new THREE.Box3().setFromObject(tNode);
          if (tBox.isEmpty()) return [null, isFront, null];
          const wCenter = new THREE.Vector3();
          tBox.getCenter(wCenter);
          const pCenter = tNode.parent.worldToLocal(wCenter.clone());
          const pivot = new THREE.Group();
          pivot.name = tName + '_jesko_pivot';
          pivot.position.copy(pCenter);
          tNode.parent.add(pivot);
          [tName, wName, rName].forEach((nm) => {
            const part = model.getObjectByName(nm);
            if (part && part.parent) {
              const pPos = new THREE.Vector3();
              part.getWorldPosition(pPos);
              pivot.attach(part);
            }
          });
          pivot.updateMatrixWorld(true);
          return [pivot, isFront, null];
        }) : []),
        [model.getObjectByName('splitWheel_fl'), true, null],
        [model.getObjectByName('splitWheel_fr'), true, null],
        [model.getObjectByName('splitWheel_bl'), false, null],
        [model.getObjectByName('splitWheel_br'), false, null],
        [model.getObjectByName('wheel-front-left') || model.getObjectByName('wheelFrontLeft') || model.getObjectByName('mesh_4_7nr'), true, null],
        [model.getObjectByName('wheel-front-right') || model.getObjectByName('wheelFrontRight') || model.getObjectByName('mesh_4_7nr002'), true, null],
        [model.getObjectByName('wheel-back-left') || model.getObjectByName('wheelBackLeft') || model.getObjectByName('mesh_4_7nr001'), false, null],
        [model.getObjectByName('wheel-back-right') || model.getObjectByName('wheelBackRight') || model.getObjectByName('mesh_4_7nr003'), false, null],
        [model.getObjectByName('mesh_20_40nr'), true, null],
        [model.getObjectByName('mesh_20_40nr002'), true, null],
        [model.getObjectByName('mesh_20_40nr001'), false, null],
        [model.getObjectByName('mesh_20_40nr003'), false, null]
      ];
      wheelSpecs.forEach(([spinNode, isFront, steerNode]) => {
        if (!spinNode) return;
        let targetSpin = spinNode;
        let frontResolved = isFront;
        if (!spinNode.isBone) {
          const wBox = new THREE.Box3().setFromObject(spinNode);
          if (wBox.isEmpty()) return;
          const wPos = new THREE.Vector3();
          spinNode.getWorldPosition(wPos);
          const wCenter = new THREE.Vector3();
          wBox.getCenter(wCenter);
          if (frontResolved === null) {
            frontResolved = wCenter.clone().applyMatrix4(invModelMat4).z >= 0;
          }
          if (wPos.distanceTo(wCenter) > 0.08 && spinNode.parent) {
            const pCenter = spinNode.parent.worldToLocal(wCenter.clone());
            const pivot = new THREE.Group();
            pivot.name = spinNode.name + '_pivot';
            pivot.position.copy(pCenter);
            spinNode.parent.add(pivot);
            pivot.add(spinNode);
            spinNode.position.sub(pCenter);
            pivot.updateMatrixWorld(true);
            targetSpin = pivot;
          }
        }
        const stNode = steerNode || (frontResolved ? targetSpin : null);
        glbWheels.push({
          node: targetSpin,
          steerNode: stNode,
          sameNode: stNode === targetSpin,
          front: Boolean(frontResolved),
          baseSpinQ: targetSpin.quaternion.clone(),
          spinAxis: invAxis(targetSpin, new THREE.Vector3(1, 0, 0)),
          baseSteerQ: stNode ? stNode.quaternion.clone() : null,
          steerAxis: (stNode && stNode.parent) ? invAxis(stNode.parent, new THREE.Vector3(0, 1, 0)) : null
        });
      });
      g.userData.glbReady = true;
      if (typeof g.userData.onGlbLoaded === 'function') g.userData.onGlbLoaded(model);
    }).catch(() => {});
  }

  if (name) {
    const tag = makeNameSprite(name);
    tag.position.y = carType === 'offroad' ? 2.65 : 2.20;
    g.add(tag);
  }
  g.userData = { bodyWrap, wheels, glbWheels, headMat, tailMat, carType };
  return g;
}

const _qSpin = new THREE.Quaternion();
const _qSteer = new THREE.Quaternion();

export function updateVehicleWheels(ud, deltaSpin, steer = 0) {
  if (!ud) return;
  ud._wheelSpin = ((ud._wheelSpin || 0) + deltaSpin) % (Math.PI * 200);
  const spin = ud._wheelSpin;
  const steerAng = steer * 0.34;
  if (ud.wheels) {
    ud.wheels.forEach((w, wi) => {
      if (w.children && w.children[0]) w.children[0].rotation.x += deltaSpin;
      if (wi < 2) w.rotation.y = steerAng;
    });
  }
  if (ud.glbWheels) {
    ud.glbWheels.forEach((gw) => {
      if (gw.spinAxis && gw.baseSpinQ) {
        gw.node.quaternion.copy(gw.baseSpinQ).multiply(_qSpin.setFromAxisAngle(gw.spinAxis, spin));
        if (gw.front && gw.steerNode && gw.steerAxis && gw.baseSteerQ) {
          if (gw.sameNode) {
            gw.node.quaternion.premultiply(_qSteer.setFromAxisAngle(gw.steerAxis, steerAng));
          } else {
            gw.steerNode.quaternion.copy(gw.baseSteerQ).premultiply(_qSteer.setFromAxisAngle(gw.steerAxis, steerAng));
          }
        }
      } else {
        gw.node.rotation.x += deltaSpin;
        if (gw.front) gw.node.rotation.y = steerAng;
      }
    });
  }
}

/* =====================================================================
   Characters, Props & Trees
   ===================================================================== */
export function createCharacterMesh({ skinColor = '#ff7a93', name = 'Player', roleBadge = '' } = {}) {
  const g = new THREE.Group();
  const mainMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.42, metalness: 0.18 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xfde2c4, roughness: 0.6 });

  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.85, 0.42), mainMat);
  torso.position.y = 1.15; torso.castShadow = true; g.add(torso);

  const head = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.56, 0.56), skinMat);
  head.position.y = 1.92; head.castShadow = true; g.add(head);

  const visor = new THREE.Mesh(
    new THREE.BoxGeometry(0.44, 0.16, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: 0x38bdf8, emissiveIntensity: 0.55 })
  );
  visor.position.set(0, 1.95, 0.28); g.add(visor);

  const armL = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.72, 0.24), mainMat);
  armL.position.set(-0.52, 1.12, 0); armL.castShadow = true; g.add(armL);

  const armR = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.72, 0.24), mainMat);
  armR.position.set(0.52, 1.12, 0); armR.castShadow = true; g.add(armR);

  const legL = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.72, 0.28), darkMat);
  legL.position.set(-0.19, 0.36, 0); legL.castShadow = true; g.add(legL);

  const legR = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.72, 0.28), darkMat);
  legR.position.set(0.19, 0.36, 0); legR.castShadow = true; g.add(legR);

  if (name) {
    const label = roleBadge ? `${name} [${roleBadge}]` : name;
    g.add(makeNameSprite(label));
  }

  g.userData = { armL, armR, legL, legR, phase: 0 };
  return g;
}

export function animateCharacter(mesh, anim, dt) {
  const u = mesh.userData;
  if (!u || !u.legL) return;
  if (anim === 'run' || anim === 'walk') {
    const spd = anim === 'run' ? 14 : 9;
    u.phase += dt * spd;
    const sw = Math.sin(u.phase) * (anim === 'run' ? 0.75 : 0.45);
    u.legL.rotation.x = sw; u.legR.rotation.x = -sw;
    u.armL.rotation.x = -sw; u.armR.rotation.x = sw;
  } else {
    u.legL.rotation.x *= 0.8; u.legR.rotation.x *= 0.8;
    u.armL.rotation.x *= 0.8; u.armR.rotation.x *= 0.8;
  }
}

export function createPropMesh(propType) {
  const g = new THREE.Group();
  if (propType === 'barrel') {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 1.15, 14), new THREE.MeshStandardMaterial({ color: 0x92400e, roughness: 0.7 }));
    m.position.y = 0.58; m.castShadow = true; m.receiveShadow = true; g.add(m);
  } else if (propType === 'bush') {
    const m = new THREE.Mesh(new THREE.DodecahedronGeometry(0.75, 1), new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.85 }));
    m.position.y = 0.65; m.castShadow = true; g.add(m);
  } else if (propType === 'stone') {
    const m = new THREE.Mesh(new THREE.DodecahedronGeometry(0.7, 0), new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.9 }));
    m.position.y = 0.55; m.castShadow = true; g.add(m);
  } else if (propType === 'chair') {
    const mat = new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.65 });
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.12, 0.75), mat);
    seat.position.y = 0.5; seat.castShadow = true; g.add(seat);
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.75, 0.12), mat);
    back.position.set(0, 0.92, -0.31); back.castShadow = true; g.add(back);
  } else if (propType === 'flowerpot') {
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.32, 0.6, 12), new THREE.MeshStandardMaterial({ color: 0xc2410c, roughness: 0.7 }));
    pot.position.y = 0.3; pot.castShadow = true; g.add(pot);
    const fl = new THREE.Mesh(new THREE.SphereGeometry(0.35, 10, 10), new THREE.MeshStandardMaterial({ color: 0x22c55e }));
    fl.position.y = 0.75; g.add(fl);
  } else {
    const m = new THREE.Mesh(new THREE.BoxGeometry(1.05, 1.05, 1.05), new THREE.MeshStandardMaterial({ color: 0xa16207, roughness: 0.75, map: stoneTex(1, '#b45309', '#78350f') }));
    m.position.y = 0.53; m.castShadow = true; m.receiveShadow = true; g.add(m);
  }
  return g;
}

export function createTree(x, z, scale = 1, variant = 'oak') {
  const g = new THREE.Group();
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.26 * scale, 0.36 * scale, 2.2 * scale, 8), new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.9 }));
  trunk.position.y = 1.1 * scale; trunk.castShadow = true; g.add(trunk);
  const foliageMat = new THREE.MeshStandardMaterial({ color: 0x1e6b34, roughness: 0.85 });
  const puffs = [];
  [[0, 2.8, 0, 1.4], [-0.6, 2.5, 0.2, 1.0], [0.6, 2.6, -0.2, 1.05]].forEach(([cx, cy, cz, r]) => {
    const puff = new THREE.Mesh(new THREE.SphereGeometry(r * scale, 10, 8), foliageMat);
    puff.position.set(cx * scale, cy * scale, cz * scale); puff.castShadow = true; g.add(puff);
    puffs.push(puff);
  });
  g.position.set(x, 0, z);

  const TREE_URLS = {
    oak:  '/assets/environment/tree_detailed.glb',
    pine: '/assets/environment/tree_pineTallA_detailed.glb',
    palm: '/assets/environment/tree_palmDetailedTall.glb',
    park: '/assets/environment/tree_oak.glb'
  };
  loadGlbModel(TREE_URLS[variant] || TREE_URLS.oak, { targetHeight: 6.2 * scale, groundY: true }).then((m) => {
    trunk.visible = false;
    puffs.forEach((p) => { p.visible = false; });
    g.add(m);
  }).catch(() => {});
  return g;
}

export function attachTouchControls(overlayEl, { onMove, onJump, onAction, onActionHold, actionLabel = 'E', onSprint, sprintLabel = 'RUN' }) {
  const isTouch = (window.matchMedia && window.matchMedia('(pointer: coarse) and (hover: none)').matches) || window.innerWidth < 900;
  if (!isTouch) return () => {};

  const wrap = document.createElement('div');
  wrap.className = 'mv-touch-ui';
  wrap.innerHTML = `
    <div class="mv-stick" id="mvStick"><div class="mv-knob" id="mvKnob"></div></div>
    <div class="mv-touch-btns">
      ${onSprint ? `<button type="button" class="mv-tbtn" id="mvSprintBtn">${sprintLabel}</button>` : ''}
      ${(onActionHold || onAction) ? `<button type="button" class="mv-tbtn accent" id="mvActBtn">${actionLabel}</button>` : ''}
      ${onJump ? '<button type="button" class="mv-tbtn primary" id="mvJumpBtn">JUMP</button>' : ''}
    </div>`;
  overlayEl.appendChild(wrap);

  const stick = wrap.querySelector('#mvStick');
  const knob = wrap.querySelector('#mvKnob');
  let activeId = null;

  const updateStick = (clientX, clientY) => {
    const r = stick.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const maxR = r.width / 2 - 14;
    let dx = clientX - cx, dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) { dx = (dx / dist) * maxR; dy = (dy / dist) * maxR; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    onMove(dx / maxR, -dy / maxR);
  };

  stick.addEventListener('pointerdown', (e) => { activeId = e.pointerId; stick.setPointerCapture(e.pointerId); updateStick(e.clientX, e.clientY); });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === activeId) updateStick(e.clientX, e.clientY); });
  const endStick = (e) => {
    if (e.pointerId !== activeId) return;
    activeId = null; knob.style.transform = 'translate(0px, 0px)'; onMove(0, 0);
  };
  stick.addEventListener('pointerup', endStick);
  stick.addEventListener('pointercancel', endStick);

  const bindHold = (btn, cb) => {
    if (!btn || !cb) return;
    let pid = null;
    const down = (e) => {
      e.preventDefault();
      if (pid !== null) return;
      pid = e.pointerId;
      try { btn.setPointerCapture(e.pointerId); } catch {}
      btn.classList.add('on');
      cb(true);
    };
    const up = (e) => {
      if (e.pointerId !== pid) return;
      pid = null;
      btn.classList.remove('on');
      cb(false);
    };
    btn.addEventListener('pointerdown', down);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
  };

  if (onJump) wrap.querySelector('#mvJumpBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); onJump(); });
  if (onActionHold) bindHold(wrap.querySelector('#mvActBtn'), onActionHold);
  else if (onAction) wrap.querySelector('#mvActBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); onAction(); });
  if (onSprint) bindHold(wrap.querySelector('#mvSprintBtn'), onSprint);
  wrap.addEventListener('contextmenu', (e) => e.preventDefault());
  return () => wrap.remove();
}
