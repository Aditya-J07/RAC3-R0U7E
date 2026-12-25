import * as THREE from 'three';

/**
 * Toggleable AI Navigation Debug Overlay:
 * Visualizes pre-computed road centerlines, bridge/overlap elevation coding,
 * usable left/right road boundary rails, checkpoint links, and live bot
 * segment / look-ahead targeting. Disabled by default during normal gameplay.
 */
export function createAiNavDebugOverlay(scene, navGraph, activeCheckpoints = []) {
  const root = new THREE.Group();
  root.name = 'aiNavDebugOverlay';
  root.visible = false;
  scene.add(root);

  let enabled = false;
  let staticBuilt = false;
  let botLineGeo = null;
  let botCurMesh = null;
  let botLookMesh = null;
  let botTargetSegLine = null;
  let lastSegIdx = -1;

  function buildStatic() {
    if (staticBuilt || !navGraph || !navGraph.segments?.length) return;
    staticBuilt = true;

    const leftPts = [];
    const rightPts = [];
    const cpPts = [];

    for (const seg of navGraph.segments) {
      const ns = seg.nodes;
      if (!ns || ns.length < 2) continue;

      const centerPts = [];
      for (let i = 0; i < ns.length; i++) {
        const n = ns[i];
        const yOff = n.y + 0.45;
        centerPts.push(new THREE.Vector3(n.x, yOff, n.z));

        const capL = Math.max(1.2, Math.min(n.widthL, 16));
        const capR = Math.max(1.2, Math.min(n.widthR, 16));
        const pL = new THREE.Vector3(n.x + n.lx * capL, yOff, n.z + n.lz * capL);
        const pR = new THREE.Vector3(n.x - n.lx * capR, yOff, n.z - n.lz * capR);
        leftPts.push(pL);
        rightPts.push(pR);
      }

      // Connect last node to next segment's first node smoothly
      if (seg.nextIndices?.length) {
        const nx = navGraph.segments[seg.nextIndices[0]];
        if (nx?.nodes?.length) {
          const n0 = nx.nodes[0];
          centerPts.push(new THREE.Vector3(n0.x, n0.y + 0.45, n0.z));
          const capL = Math.max(1.2, Math.min(n0.widthL, 16));
          const capR = Math.max(1.2, Math.min(n0.widthR, 16));
          leftPts.push(new THREE.Vector3(n0.x + n0.lx * capL, n0.y + 0.45, n0.z + n0.lz * capL));
          rightPts.push(new THREE.Vector3(n0.x - n0.lx * capR, n0.y + 0.45, n0.z - n0.lz * capR));
        }
      }

      const color = (seg.isBridge || seg.hasOverlap)
        ? 0xf59e0b
        : (seg.isRamp ? 0xc084fc : 0x38bdf8);

      const segGeo = new THREE.BufferGeometry().setFromPoints(centerPts);
      const segLine = new THREE.Line(segGeo, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.92 }));
      segLine.frustumCulled = false;
      root.add(segLine);

      // Vertical post at segment start to highlight junctions/transitions & elevation
      const s0 = ns[0];
      cpPts.push(
        new THREE.Vector3(s0.x, s0.y + 0.2, s0.z),
        new THREE.Vector3(s0.x, s0.y + 5.5, s0.z)
      );
    }

    if (leftPts.length > 1) {
      const lPairs = [];
      const rPairs = [];
      for (let i = 0; i < leftPts.length - 1; i++) {
        if (leftPts[i].distanceToSquared(leftPts[i + 1]) < 900) {
          lPairs.push(leftPts[i], leftPts[i + 1]);
          rPairs.push(rightPts[i], rightPts[i + 1]);
        }
      }
      if (lPairs.length) {
        const lGeo = new THREE.BufferGeometry().setFromPoints(lPairs);
        const lLines = new THREE.LineSegments(lGeo, new THREE.LineBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.65 }));
        lLines.frustumCulled = false;
        root.add(lLines);
      }
      if (rPairs.length) {
        const rGeo = new THREE.BufferGeometry().setFromPoints(rPairs);
        const rLines = new THREE.LineSegments(rGeo, new THREE.LineBasicMaterial({ color: 0xeab308, transparent: true, opacity: 0.65 }));
        rLines.frustumCulled = false;
        root.add(rLines);
      }
    }

    // Active checkpoint to nav graph vertical beacons
    if (Array.isArray(activeCheckpoints)) {
      for (const cp of activeCheckpoints) {
        let best = null, bestD = Infinity;
        for (const n of navGraph.nodes) {
          const d = Math.hypot(cp.x - n.x, cp.z - n.z) + Math.abs((cp.y ?? n.y) - n.y) * 3;
          if (d < bestD) { bestD = d; best = n; }
        }
        if (best) {
          cpPts.push(
            new THREE.Vector3(cp.x, (cp.y ?? best.y) + 0.3, cp.z),
            new THREE.Vector3(best.x, best.y + 6.5, best.z)
          );
        }
      }
    }

    if (cpPts.length) {
      const cGeo = new THREE.BufferGeometry().setFromPoints(cpPts);
      const cLines = new THREE.LineSegments(cGeo, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 }));
      cLines.frustumCulled = false;
      root.add(cLines);
    }

    // Dynamic bot markers
    botCurMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0x06b6d4 })
    );
    botLookMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.42, 12, 12),
      new THREE.MeshBasicMaterial({ color: 0xf43f5e })
    );
    botLineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]);
    const botRay = new THREE.Line(botLineGeo, new THREE.LineBasicMaterial({ color: 0xf43f5e }));
    botRay.frustumCulled = false;
    botCurMesh.visible = false;
    botLookMesh.visible = false;
    botRay.visible = false;
    botRay.name = 'botLookLine';
    root.add(botCurMesh, botLookMesh, botRay);
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
    if (enabled && !staticBuilt) buildStatic();
    root.visible = enabled;
    return enabled;
  }

  function update(botDebug) {
    if (!enabled || !staticBuilt) return;
    const rayLine = root.getObjectByName('botLookLine');
    if (!botDebug) {
      if (botCurMesh) botCurMesh.visible = false;
      if (botLookMesh) botLookMesh.visible = false;
      if (rayLine) rayLine.visible = false;
      return;
    }

    if (botCurMesh && botDebug.curNode) {
      botCurMesh.visible = true;
      botCurMesh.position.set(botDebug.curNode.x, botDebug.curNode.y + 0.9, botDebug.curNode.z);
    }
    if (botLookMesh && botDebug.lookTarget) {
      botLookMesh.visible = true;
      botLookMesh.position.set(botDebug.lookTarget.x, (botDebug.lookTarget.y ?? (botDebug.pos?.y || 0)) + 1.1, botDebug.lookTarget.z);
    }
    if (rayLine && botDebug.pos && botDebug.lookTarget) {
      rayLine.visible = true;
      const arr = botLineGeo.attributes.position.array;
      arr[0] = botDebug.pos.x; arr[1] = botDebug.pos.y + 0.9; arr[2] = botDebug.pos.z;
      arr[3] = botDebug.lookTarget.x; arr[4] = (botDebug.lookTarget.y ?? botDebug.pos.y) + 1.1; arr[5] = botDebug.lookTarget.z;
      botLineGeo.attributes.position.needsUpdate = true;
    }

    // Highlight active segment
    if (typeof botDebug.segIdx === 'number' && botDebug.segIdx !== lastSegIdx && navGraph?.segments?.[botDebug.segIdx]) {
      lastSegIdx = botDebug.segIdx;
      if (botTargetSegLine) {
        root.remove(botTargetSegLine);
        botTargetSegLine.geometry.dispose();
        botTargetSegLine.material.dispose();
        botTargetSegLine = null;
      }
      const ns = navGraph.segments[lastSegIdx].nodes;
      if (ns?.length >= 2) {
        const pts = ns.map(n => new THREE.Vector3(n.x, n.y + 0.68, n.z));
        const g = new THREE.BufferGeometry().setFromPoints(pts);
        botTargetSegLine = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xfacc15 }));
        botTargetSegLine.frustumCulled = false;
        root.add(botTargetSegLine);
      }
    }
  }

  function dispose() {
    root.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
        else o.material.dispose();
      }
    });
    scene.remove(root);
  }

  return {
    root,
    isEnabled: () => enabled,
    setEnabled,
    toggle: () => setEnabled(!enabled),
    update,
    dispose
  };
}
