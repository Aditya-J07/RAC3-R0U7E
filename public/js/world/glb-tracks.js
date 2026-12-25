import { THREE } from './three-helpers.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MESH_TABLE, RACE_ROUTES, resolveRouteMeshName } from './race-routes.js';

export { MESH_TABLE, RACE_ROUTES };
export const USE_LEGACY_ROUTES = false;

export const GLB_TRACK_DEFS = {
  alps: {
    name: 'Asphalt 8 Alps',
    url: '/assets/racing/tracks/alps.glb',
    scale: 1.0, rotX: 0, shiftY: 0, hasCheckpoints: false, strictRoadKeep: false, mode: 'loop', guideDots: false,
    goalText: 'Finish the laps to win!',
    sky: 0x93c5fd, fog: 0xdbeafe, fogD: 0.00045, sunInt: 2.35,
    weatherLabel: 'Alpine Peaks',
    fallbackSpawn: { x: 109.8, y: 24.0, z: -179.2, yaw: -1.87 }
  },
  paris: {
    name: 'Asphalt 7 Paris',
    url: '/assets/racing/tracks/paris.glb',
    scale: 0.012, rotX: 0, shiftY: 0, hasCheckpoints: true, mode: 'route', guideDots: true,
    goalText: 'Follow yellow dots through checkpoints!',
    sky: 0x93c5fd, fog: 0xdbeafe, fogD: 0.00042, sunInt: 2.30,
    weatherLabel: 'Paris Boulevards',
    fallbackSpawn: { x: -261.62, y: 29.33, z: 20.69, yaw: 1.088 }
  },
  barcelona: {
    name: 'Asphalt 8 Barcelona',
    url: '/assets/racing/tracks/barcelona.glb',
    scale: 80.0, rotX: 0, shiftY: 0, hasCheckpoints: true, mode: 'random10', guideDots: false, randomTarget: 10,
    goalText: 'Collect 10 random checkpoints first to win!',
    sky: 0x7dd3fc, fog: 0xbae6fd, fogD: 0.00045, sunInt: 2.40,
    weatherLabel: 'Sunny Barcelona',
    fallbackSpawn: { x: 756.79, y: 16.50, z: 441.34, yaw: -2.783 }
  },
  tokyo: {
    name: 'Asphalt 8 Tokyo',
    url: '/assets/racing/tracks/tokyo.glb',
    scale: 1.0, rotX: 0, shiftY: 0, hasCheckpoints: true, mode: 'route', guideDots: false, nightTokyo: true,
    goalText: 'Race the full Tokyo Neon expressway, tunnel & Rainbow Bridge!',
    sky: 0x0b193d, fog: 0x132756, fogD: 0.00018, sunInt: 1.55,
    weatherLabel: 'Neon Night Tokyo',
    fallbackSpawn: { x: 85.0, y: 0.26, z: 1247.35, yaw: Math.PI }
  },
  la: {
    name: 'Asphalt Los Angeles',
    url: '/assets/racing/tracks/la.glb',
    scale: 0.008, rotX: 0, shiftY: 0, hasCheckpoints: true, mode: 'route', guideDots: false,
    goalText: 'Race the full Los Angeles city circle to win!',
    sky: 0xfdba74, fog: 0xfed7aa, fogD: 0.00038, sunInt: 2.45,
    weatherLabel: 'LA Freeway',
    fallbackSpawn: { x: -670.8, y: 57.3, z: 314.5, yaw: 1.21 }
  },
  tahiti: {
    name: 'Tahiti Dirt',
    url: '/assets/racing/tracks/tahiti.glb',
    scale: 1.0, rotX: 0, shiftY: 0, hasCheckpoints: false, strictRoadKeep: true, mode: 'loop', guideDots: false,
    goalText: 'Finish the laps to win!',
    sky: 0x38bdf8, fog: 0xbae6fd, fogD: 0.00060, sunInt: 2.40,
    weatherLabel: 'Tropical Rally',
    fallbackSpawn: { x: 85.6, y: 0.5, z: 318.5, yaw: -1.49 }
  }
};

const TRACK_GLB_CACHE = new Map();
const loader = new GLTFLoader();

function loadRawTrack(url, onProgress) {
  let prom = TRACK_GLB_CACHE.get(url);
  if (!prom) {
    prom = new Promise((resolve, reject) => {
      loader.load(url, (gltf) => {
        const root = gltf.scene || (gltf.scenes && gltf.scenes[0]);
        if (!root) return reject(new Error('Empty track GLB'));
        resolve(root);
      }, (ev) => {
        if (onProgress && ev.total) onProgress(Math.round((ev.loaded / ev.total) * 100));
      }, reject);
    });
    TRACK_GLB_CACHE.set(url, prom);
  }
  return prom.then((tpl) => tpl.clone(true));
}

export async function buildGlbTrackWorld(trackId, scene, onProgress) {
  const def = GLB_TRACK_DEFS[trackId];
  if (!def) throw new Error('Unknown GLB track: ' + trackId);

  const rawRoot = await loadRawTrack(def.url, onProgress);
  const holder = new THREE.Group();
  rawRoot.scale.setScalar(def.scale);
  if (def.rotX) rawRoot.rotation.x = def.rotX;
  if (def.shiftY) rawRoot.position.y = def.shiftY;
  holder.add(rawRoot);
  scene.add(holder);
  holder.updateMatrixWorld(true);

  // Separate spatial grids: Road Surfaces vs Terrain/Walls so overhangs never hijack car ground height!
  const CELL = 55;
  const roadGrid = new Map();
  const solidGrid = new Map();
  const barrierGrid = new Map();

  function addToGrid(grid, entry) {
    const b = entry.box;
    const x0 = Math.floor(b.min.x / CELL), x1 = Math.floor(b.max.x / CELL);
    const z0 = Math.floor(b.min.z / CELL), z1 = Math.floor(b.max.z / CELL);
    if ((x1 - x0) * (z1 - z0) > 120) {
      if (!grid.has('__GLOBAL__')) grid.set('__GLOBAL__', []);
      grid.get('__GLOBAL__').push(entry);
    } else {
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const k = `${cx},${cz}`;
          let arr = grid.get(k);
          if (!arr) { arr = []; grid.set(k, arr); }
          arr.push(entry);
        }
      }
    }
  }

  const roadMeshes = [];
  const rampMeshes = [];
  const minimapRoadMeshes = [];
  const physicsSurfaces = [];
  const roadBox = new THREE.Box3();
  const recolorCache = new Map();
  let tahitiGrassTex = null;
  const tahitiMergedMeshes = [];
  const tahitiOpaqueMapMeshes = [];
  const getStyledMat = (key, opts) => {
    if (!recolorCache.has(key)) {
      recolorCache.set(key, new THREE.MeshStandardMaterial(opts));
    }
    return recolorCache.get(key);
  };

  holder.traverse((o) => {
    if (!o.isMesh) return;
    o.receiveShadow = true;
    const nodeName = o.name || '';
    const matName = (o.material && o.material.name) || '';
    const nm = `${nodeName} ${matName}`;
    const box = new THREE.Box3().setFromObject(o);
    const sz = new THREE.Vector3();
    box.getSize(sz);

    // Hide author editor splines/cameras/lights/opaque black ray planes & untextured skyboxes so debug/sky/black blockers never appear
    if (/Dummy001|PreviewCam|RaceStartCam|CENTER_ROUTE|customspline|box_sun|camera_|dir_light|traffic_left|traffic_right|bollywood_rays|bar_Tunnel_HDRI/i.test(nm)) {
      o.visible = false;
      return;
    }
    if (/panorama|sky|cloud|flare|horizon/i.test(nm)) {
      if (!o.material || !o.material.map) o.visible = false;
      return;
    }
    if (sz.x > 1600 && sz.y > 400) return;

    // Fix untextured or tiny placeholder-texture meshes so trees, trucks, sea & concrete never render stark white!
    const m = o.material;
    const img = m && m.map && m.map.image;
    const isTinyPlaceholder = Boolean(img && img.width > 0 && img.width <= 8 && img.height <= 8);
    if (trackId === 'tahiti' && /Merged_materials/i.test(matName)) {
      tahitiMergedMeshes.push({ mesh: o, box, sz, nodeName, matName });
      return;
    }
    if (trackId === 'tahiti' && m && m.map) {
      if (/^mat_tex240_45$/i.test(matName)) tahitiGrassTex = m.map;
      else if (!tahitiGrassTex && /^mat_tex240_49$/i.test(matName)) tahitiGrassTex = m.map;
    }
    if (m && (!m.map || isTinyPlaceholder || /Merged_materials/i.test(matName))) {
      if (/sea_mesh|sea_02|SEA_LAKE|tok_fpp_sea|tok_sea|bar_.*water|bar_waves|waterflow/i.test(nm)) {
        o.material = getStyledMat(trackId + '_sea', {
          color: trackId === 'tokyo' ? 0x0b3a66 : 0x0284c7,
          roughness: 0.16, metalness: 0.25, side: THREE.DoubleSide
        });
      } else if (/branch_yellow/i.test(nm)) {
        o.material = getStyledMat('tree_gold', { color: 0xca8a04, roughness: 0.85, side: THREE.DoubleSide });
      } else if (/trunk_tree|Branch_01/i.test(nm)) {
        o.material = getStyledMat('tree_bark', { color: 0x5c3a21, roughness: 0.92 });
      } else if (/branch_green|top_trees|trees|hedge|bush/i.test(nm) && !/Light|Glow|TreeLight|mainTreeGlow/i.test(nm)) {
        o.material = getStyledMat('foliage_green', { color: 0x166534, roughness: 0.85, side: THREE.DoubleSide });
      } else if (/TruckTrailer/i.test(nm)) {
        o.material = getStyledMat('truck_trailer', { color: 0x1e3a8a, roughness: 0.45, metalness: 0.3 });
      } else if (/Truck_Wheels/i.test(nm)) {
        o.material = getStyledMat('truck_wheel', { color: 0x18181b, roughness: 0.9 });
      } else if (/Truck/i.test(nm)) {
        o.material = getStyledMat('truck_cab', { color: 0x94a3b8, roughness: 0.38, metalness: 0.45 });
      } else if (/ferriswheel.*AUX_col_red/i.test(nm)) {
        o.material = getStyledMat('ferris_red', { color: 0xdc2626, emissive: 0x991b1b, emissiveIntensity: 0.45, roughness: 0.4, metalness: 0.4 });
      } else if (/iluminated|lightpannel|GreenLed|mainTreeGlow|TreeLight|prop_light|lamp|billboard|Poster_Mall|arrow/i.test(nm)) {
        o.material = getStyledMat('neon_' + (nodeName.length % 4), {
          color: 0xe0f2fe,
          emissive: (nodeName.length % 3 === 0) ? 0x22d3ee : ((nodeName.length % 3 === 1) ? 0xf472b6 : 0xfacc15),
          emissiveIntensity: trackId === 'tokyo' ? 1.45 : 0.45,
          roughness: 0.35
        });
      } else if (/pavement|sidewalk|Concrete|Wall|barrier|bridge|highway/i.test(nm)) {
        o.material = getStyledMat('concrete_fix', { color: 0x475569, roughness: 0.85, metalness: 0.1 });
      } else if (trackId === 'tahiti' && /Merged_materials/i.test(matName)) {
        o.material = sz.y <= 5.5
          ? getStyledMat('tahiti_moss_earth', { color: 0x3b5328, roughness: 0.92 })
          : getStyledMat('tahiti_wall_stone', { color: 0x57534e, roughness: 0.88 });
      } else if (!m.map || /Merged_materials/i.test(matName)) {
        o.material = getStyledMat('neutral_urban_' + trackId, {
          color: trackId === 'tokyo' ? 0x334155 : 0x64748b,
          roughness: 0.82
        });
      }
    } else if (trackId === 'tokyo' && m && m.map) {
      // Boost existing Tokyo night signage & building lights so neon billboards pop!
      if (/lightpannel|glows|iluminated|GreenLed|ANIM/i.test(nm) && !m.emissiveMap) {
        o.material = m.clone();
        o.material.emissiveMap = m.map;
        o.material.emissive = new THREE.Color(0xffffff);
        o.material.emissiveIntensity = 1.25;
      }
    }

    // Keep Barcelona invisible helper boundaries in barrierGrid without ugly white visual blocks
    if (/walls_helper/i.test(nm)) {
      o.visible = false;
    }

    let isRoad = false;
    let isMapRoad = false;
    let isRamp = false;
    if (trackId === 'alps') {
      isRoad = /alp_asphalt|ConcreteRoad|BridgeConcrete|atlas_asphalt|snowDETACHAR|tok_harbour_metalFloor02/i.test(nodeName) && !/shadow|decal/i.test(nodeName);
      isMapRoad = /alp_asphalt|ConcreteRoad|BridgeConcrete|atlas_asphalt|snowDETACHAR/i.test(nodeName) && !/shadow|decal/i.test(nodeName);
    } else if (trackId === 'paris') {
      isRoad = /road_Asphalt|PAR_Asphalt|PAR_CobblerRoad|PAR_PlaceVendomeRoad|road_street/i.test(nm) && !/BGBuildings|fog|sidewalk|props|sign/i.test(nm);
      isMapRoad = /road_Asphalt|PAR_Asphalt|PAR_CobblerRoad|PAR_PlaceVendomeRoad/i.test(nm) && !/BGBuildings|fog|sidewalk/i.test(nm);
    } else if (trackId === 'barcelona') {
      isRoad = /bar_Race_\d+_Road|bar_Area_\d+_Road|bar_Tunnel_0\d_Road|bar_Tunnel_0\d_Concrete/i.test(nodeName) && !/block|_Props_|arrow|fake|hdri|Decals/i.test(nodeName);
      isMapRoad = /bar_Race_\d+_Road|bar_Area_\d+_Road|bar_Tunnel_0\d_Road/i.test(nodeName) && !/block|_Props_|arrow|fake|hdri|Decals/i.test(nodeName);
    } else if (trackId === 'tokyo') {
      isRamp = /Tile_stripes_yellow|striped_ramp/i.test(nm);
      isRoad = (/tok_zone_\d+.*asphalt|tok_.*_asphalt/i.test(nodeName) || isRamp) && !/shadow|decal/i.test(nodeName);
      isMapRoad = /tok_zone_\d+.*asphalt|tok_.*_asphalt/i.test(nodeName) && !/shadow|decal|_reverse_/i.test(nodeName);
    } else if (trackId === 'la') {
      isRoad = /^road1|^road2|^mmm_road/i.test(matName) && !/waterdrain/i.test(nodeName);
      isMapRoad = isRoad;
    } else if (trackId === 'tahiti') {
      isRamp = false;
      isRoad = /^(?:mat_tex240|mat_tex240_(?:0|1|2|3|4|5|6|7|8|9|10|12|38|39|42|43|44|45|48|49|50|51|74|79|89|90|92|97))$/i.test(matName);
      isMapRoad = /^(?:mat_tex240|mat_tex240_(?:0|1|2|3|4|6|9|10|38|45|48|49|51|74|89|90|97))$/i.test(matName);
    }

    const isCityAuditMap = trackId === 'paris' || trackId === 'barcelona' || trackId === 'tokyo';
    const isArrowGuide = /fx_Arrowright|Arrows_nobatching|StartLine_Arrows|bar_arrows/i.test(nm);
    const isHelperWall = /walls_helper/i.test(nm);
    const isDecalFenceOrFog = /bar_Area_\d+_Decals_Fences|FogPlanes|Fog__PAR/i.test(nm);
    const hasCutoutAlpha = Boolean(o.material && (o.material.alphaTest > 0 || o.material.transparent));

    let isBarrier = false;
    let isPassThrough = false;
    let customCitySurface = null;

    if (isCityAuditMap) {
      // Scoped collider rules for Paris, Barcelona, and Tokyo (leaves Los Angeles / Alps / Tahiti untouched)
      if (trackId === 'paris') {
        const isParisVisualOnly = isArrowGuide || isDecalFenceOrFog ||
          /Dummy001|FogPlanes|Trees__PAR|PAR_Forest|Decals__PAR|BuildingBottomsAlpha|AlphaAtlas/i.test(nodeName) && !/AlphaRailing|Object100_/i.test(nodeName);
        const isParisSidewalk = /PAR_Sidewalks|PAR_Grass|PAR_CleanConcrete|PAR_Street/i.test(nodeName) && !/BuildingTops|BuildingBottoms|Buildings01/i.test(nodeName);
        const isParisBuildingOrWall = /PAR_Buildings|PAR_BGBuildings|BuildingTops|BuildingBottoms|Buildings01|PAR_Landmarks|PAR_BridgesTunnels|Bridges__PAR|FireTrucks|Adbillboard|AlphaRailing|Object100_Material__4014|Object090_group|Object210_|Object238_|Object247_|Walls__PAR|PAR_Walls01|railGuard|barrier|fence/i.test(nodeName) && !isParisSidewalk;
        isBarrier = !isArrowGuide && !isDecalFenceOrFog && !isParisVisualOnly && (isHelperWall || isParisBuildingOrWall || /arrow|turnArrow|block|barrier|fence|railGuard|OrangePlastic|PAR_Walls01|Walls__PAR|Material__3933/i.test(nm));
        isPassThrough = !isRoad && !isBarrier && (isParisVisualOnly || (!isParisSidewalk && (hasCutoutAlpha || /grass|bush|shrub|weed|fern|plant|foliage|vegeta|decal|godray|shadow|wire|cable|marker/i.test(nodeName))));
        if (!isRoad && !isPassThrough && !isBarrier && isParisSidewalk) {
          customCitySurface = /PAR_Grass|Grass01|Grass02/i.test(nodeName) ? 'grass' : 'concrete';
        }
      } else if (trackId === 'barcelona') {
        const isBarVisualOnly = isArrowGuide || isDecalFenceOrFog ||
          /bar_.*_Decals_|bar_.*_Foliage_|bar_Tunnel_HDRI|bar_Backgrounds|bar_water|godraySpot|tile_leaf|tile_treebark|bar_decal_background/i.test(nodeName);
        const isBarSidewalk = /bar_.*Concrete_StaticMesh_bar_tile_floor|bar_.*Concrete_StaticMesh_bar_tile_grass/i.test(nodeName);
        const isBarBuildingOrWall = /bar_.*_Buildings_|bar_.*_Concrete_StaticMesh_(?!bar_tile_floor|bar_tile_grass)|bar_ScienceCenter|bar_GasFenosa|bar_MapfreTowers|bar_Towers_StaticMesh|bar_Fish_StaticMesh|bar_prop_pillar|bar_Tunnel_01LOD|bar_.*_Props_StaticMesh_(?:bar_atlas_areas|Material__222538)/i.test(nodeName);
        isBarrier = !isArrowGuide && !isDecalFenceOrFog && !isBarVisualOnly && !isBarSidewalk && (isHelperWall || isBarBuildingOrWall || /block|barrier|fence|railGuard/i.test(nodeName));
        isPassThrough = !isRoad && !isBarrier && (isBarVisualOnly || (!isBarSidewalk && (hasCutoutAlpha || /tree|leaf|foliage|vegeta|decal|godray|shadow/i.test(nodeName))));
        if (!isRoad && !isPassThrough && !isBarrier && isBarSidewalk) {
          customCitySurface = /tile_grass/i.test(nodeName) ? 'grass' : 'concrete';
        }
      } else if (trackId === 'tokyo') {
        // Note: tokyo.glb reuses "hedge.009_*" material names across solid buildings & sidewalks, so inspect nodeName!
        const isTokVisualOnly = isArrowGuide || isDecalFenceOrFog ||
          /_reflect_|_Reflect_|_glows_|_Glows_|tok_animpannels|tok_sea_|trees_top|trunk_tree|TreeLight|mainTreeGlow|prop_light|xmas_prop|christmas_stuff|cris_vegetation|Poster_Mall|tok_.*_Reflect/i.test(nodeName);
        const isTokSidewalk = /sidewalk|tok_tile_ground|tok_zone_03_04_levelshapes_Material__133164/i.test(nodeName);
        const isTokBuildingOrWall = /tok_zone_.*_levelshapes_(?!.*sidewalk|.*ground|.*Material__133164)|tok_shoppingmall_|tok_ShoppingMall_Details|Train_0\d|Object01[567]_Train|tren002|tok_zone_.*_props_(?:.*atlas_city|.*hedge|.*hedgebush|.*hedge_fill)/i.test(nodeName);
        isBarrier = !isArrowGuide && !isDecalFenceOrFog && !isTokVisualOnly && !isTokSidewalk && (isHelperWall || isTokBuildingOrWall || /block|barrier|fence|railGuard/i.test(nodeName));
        isPassThrough = !isRoad && !isBarrier && (isTokVisualOnly || (!isTokSidewalk && hasCutoutAlpha && !/glass|hedge/i.test(nodeName)));
        if (!isRoad && !isPassThrough && !isBarrier && isTokSidewalk) {
          customCitySurface = 'concrete';
        }
      }
    } else {
      const isTahitiBarrier = trackId === 'tahiti' && /^mat_tex240_(?:13|16|17|18|25|26|27|28|29|30|31|32|33|34|35|36|37|47|53|77|86|87|88|93|94|95)$/i.test(matName);
      isBarrier = !isArrowGuide && !isDecalFenceOrFog && (isHelperWall || isTahitiBarrier || /arrow|turnArrow|animpannels.*arrow|block|barrier|fence|railGuard|OrangePlastic|PAR_Walls01|Walls__PAR|Material__3933/i.test(nm));
      const isFoliage = isArrowGuide || isDecalFenceOrFog || /grass|bush|shrub|weed|fern|plant|foliage|vegeta|pile_?snow|hideonbreak|decal|godray|shadow|wire|cable|break_road_marker|Road_Marker|Plastic_net|WHITE_WHITE/i.test(nm) || /^alpha$/i.test(matName);
      isPassThrough = !isRoad && !isBarrier && (hasCutoutAlpha || isFoliage);
    }
    if (trackId === 'tahiti' && m && m.map && !isTinyPlaceholder && m.alphaTest === 0 && !m.transparent) {
      tahitiOpaqueMapMeshes.push(o);
    }

    const entry = { mesh: o, box, isRoad, isBarrier };
    if (isRoad) {
      addToGrid(roadGrid, entry);
      roadMeshes.push(o);
      if (isRamp) rampMeshes.push(o);
      roadBox.union(box);
      if (isMapRoad) minimapRoadMeshes.push(o);

      const isBridge = /BridgeConcrete|Bridge/i.test(nm) || (trackId === 'tahiti' && /^mat_tex240_51$/i.test(matName));
      let surfaceType = 'dry_asphalt';
      if (isRamp) surfaceType = 'ramp';
      else if (trackId === 'tahiti') surfaceType = /mud|dirt/i.test(nm) ? 'dirt' : 'gravel';
      else if (trackId === 'alps') surfaceType = /snowDETACHAR|snow/i.test(nm) ? 'snow' : 'cold_asphalt';
      else if (isBridge) surfaceType = 'bridge';
      else if (/ConcreteRoad|Tunnel.*Concrete/i.test(nm)) surfaceType = 'concrete';
      physicsSurfaces.push({
        mesh: o,
        box,
        kind: 'road',
        surfaceType,
        isBridge,
        label: `${surfaceType}:${(nodeName || matName || 'road').slice(0, 42)}`
      });
    } else if (!isPassThrough) {
      addToGrid(solidGrid, entry);
      if (isBarrier) addToGrid(barrierGrid, entry);
      const isAlpsBridgeDetail = trackId === 'alps' && /BridgeDetails/i.test(nm) && !/billboard/i.test(nm);
      const isDecorOnly = isCityAuditMap
        ? false
        : (!isAlpsBridgeDetail && /tree|trunk|branch|hedge|bush|grass|lamp|light|pole|sign|billboard|poster|sky|panorama|cloud|sea_mesh|sea_02|SEA_LAKE|tok_.*sea|water|ferris|building|tower|house|BGBuildings|window|glass|BridgeDetails|Cable_Bridge|Fog|Arrow|Decal|Truck|Crane|Boat|Ship|Person|Crowd/i.test(nm));
      if (isBarrier) {
        physicsSurfaces.push({
          mesh: o,
          box,
          kind: 'barrier',
          surfaceType: 'concrete',
          isBridge: false,
          exactTriMesh: trackId === 'tahiti',
          doubleSidedBarrier: trackId === 'tahiti',
          label: `barrier:${(nodeName || matName || 'wall').slice(0, 42)}`
        });
      } else if (!isDecorOnly) {
        const surfT = customCitySurface || (isAlpsBridgeDetail ? 'concrete' : (trackId === 'alps' ? 'snow' : (trackId === 'tahiti' ? 'dirt' : 'grass')));
        physicsSurfaces.push({
          mesh: o,
          box,
          kind: 'terrain',
          surfaceType: surfT,
          isBridge: isAlpsBridgeDetail,
          label: `${surfT}:${(nodeName || matName || 'terrain').slice(0, 42)}`
        });
      }
    }
  });

  const ray = new THREE.Raycaster();
  const DOWN = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  const dirVec = new THREE.Vector3();
  const mat3 = new THREE.Matrix3();
  const worldNorm = new THREE.Vector3();

  if (trackId === 'tahiti' && tahitiMergedMeshes.length) {
    let tahitiTerrainMat = null;
    if (tahitiGrassTex) {
      const grassTex = tahitiGrassTex.clone();
      grassTex.wrapS = THREE.RepeatWrapping;
      grassTex.wrapT = THREE.RepeatWrapping;
      grassTex.needsUpdate = true;
      tahitiTerrainMat = new THREE.MeshStandardMaterial({
        map: grassTex,
        roughness: 0.92,
        metalness: 0.0,
        side: THREE.DoubleSide
      });
    } else {
      tahitiTerrainMat = getStyledMat('tahiti_moss_earth', { color: 0x3b5328, roughness: 0.92, side: THREE.DoubleSide });
    }
    const vTmp = new THREE.Vector3();
    const boxCenter = new THREE.Vector3();
    for (let i = 0; i < tahitiMergedMeshes.length; i++) {
      const item = tahitiMergedMeshes[i];
      const { mesh: o, box, sz, nodeName, matName } = item;
      if ((sz.y < 1.0 && Math.max(sz.x, sz.z) > 6) || Math.max(sz.x, sz.z) < 28 || sz.y > 8.3) {
        o.visible = false;
        continue;
      }
      box.getCenter(boxCenter);
      ray.near = 0.05;
      ray.far = sz.y + 6.0;
      ray.set(origin.set(boxCenter.x, box.max.y + 1.0, boxCenter.z), DOWN);
      const underHits = tahitiOpaqueMapMeshes.length ? ray.intersectObjects(tahitiOpaqueMapMeshes, false) : [];
      ray.near = 0;
      ray.far = Infinity;
      if (underHits.length > 0) {
        o.visible = false;
        continue;
      }
      // Genuine uncovered coastal/hillside terrain: give it tiled Tahiti grass texture with planar world UVs
      const clonedGeo = o.geometry.clone();
      const gPos = clonedGeo.attributes.position;
      o.updateMatrixWorld(true);
      const uvs = new Float32Array(gPos.count * 2);
      for (let vi = 0; vi < gPos.count; vi++) {
        vTmp.fromBufferAttribute(gPos, vi).applyMatrix4(o.matrixWorld);
        uvs[vi * 2] = (vTmp.x + vTmp.y * 0.45) * 0.075;
        uvs[vi * 2 + 1] = (vTmp.z + vTmp.y * 0.45) * 0.075;
      }
      clonedGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
      o.geometry = clonedGeo;
      o.material = tahitiTerrainMat;
      o.visible = true;
      const mEntry = { mesh: o, box, isRoad: false, isBarrier: false };
      addToGrid(solidGrid, mEntry);
      physicsSurfaces.push({
        mesh: o,
        box,
        kind: 'terrain',
        surfaceType: 'dirt',
        isBridge: false,
        label: `dirt:${(nodeName || matName || 'terrain').slice(0, 42)}`
      });
    }
  }

  function getCandidates(grid, x, z, pad = 1) {
    const targets = [];
    const cell = grid.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`);
    if (cell) {
      for (let i = 0; i < cell.length; i++) {
        const b = cell[i].box;
        if (x >= b.min.x - pad && x <= b.max.x + pad && z >= b.min.z - pad && z <= b.max.z + pad) targets.push(cell[i].mesh);
      }
    }
    const glob = grid.get('__GLOBAL__');
    if (glob) {
      for (let i = 0; i < glob.length; i++) {
        const b = glob[i].box;
        if (x >= b.min.x - pad && x <= b.max.x + pad && z >= b.min.z - pad && z <= b.max.z + pad) targets.push(glob[i].mesh);
      }
    }
    return targets;
  }

  function castDownAt(targets, x, z, yStart, far, maxHitY, preferY = null, preferTopBand = false) {
    if (!targets.length) return null;
    origin.set(x, yStart, z);
    ray.set(origin, DOWN);
    ray.far = far;
    const hits = ray.intersectObjects(targets, false);
    let topInBand = null;
    let bestY = null;
    let bestDiff = Infinity;
    for (let i = 0; i < hits.length; i++) {
      const py = hits[i].point.y;
      if (py > maxHitY) continue;
      if (preferY === null) return py;
      if (preferTopBand && py >= preferY - 1.6 && (topInBand === null || py > topInBand)) {
        topInBand = py;
      }
      const diff = Math.abs(py - preferY);
      if (diff < bestDiff) { bestDiff = diff; bestY = py; }
    }
    return topInBand !== null ? topInBand : bestY;
  }

  function probeSurface(targets, x, curY, z, maxUpStep, allowHighSnap = false) {
    if (!targets.length) return null;
    const h = castDownAt(targets, x, z, curY + Math.max(2.8, maxUpStep + 1.2), 26, curY + maxUpStep, curY, true);
    if (h !== null) return h;
    // Slight seam guard for modular road joins
    const offs = [[0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35]];
    for (let i = 0; i < offs.length; i++) {
      const sh = castDownAt(targets, x + offs[i][0], z + offs[i][1], curY + Math.max(2.5, maxUpStep + 1.0), 14, curY + maxUpStep, curY, true);
      if (sh !== null) return sh;
    }
    if (allowHighSnap) {
      return castDownAt(targets, x, z, curY + 80, 190, curY + 75, curY, false);
    }
    return null;
  }

  function sampleGround(x, curY, z, maxUpStep = 1.15, roadOnly = false, allowHighSnap = false) {
    // 1. Prioritize road surface closest to current elevation (never snaps up onto overhangs/bridges!)
    const rTargets = getCandidates(roadGrid, x, z, 1.5);
    const rHit = probeSurface(rTargets, x, curY, z, maxUpStep, allowHighSnap);
    if (rHit !== null) return rHit;
    if (roadOnly) return null;

    // 2. Fallback to terrain meshes if car drove off the road
    const sTargets = getCandidates(solidGrid, x, z, 1.2);
    return probeSurface(sTargets, x, curY, z, maxUpStep, allowHighSnap);
  }

  function isOnRamp(x, curY, z) {
    if (!rampMeshes.length) return false;
    origin.set(x, curY + 2.4, z);
    ray.set(origin, DOWN);
    ray.far = 4.0;
    const hits = ray.intersectObjects(rampMeshes, false);
    for (let i = 0; i < hits.length; i++) {
      if (Math.abs(hits[i].point.y - curY) < 1.8) return true;
    }
    return false;
  }

  function checkWallHit(x, y, z, yaw) {
    // Full 360-degree feeler against walls, barriers, and floating directional arrow signs
    const sTargets = getCandidates(solidGrid, x, z, 3.8);
    const bTargets = getCandidates(barrierGrid, x, z, 4.2);
    if (!sTargets.length && !bTargets.length) return null;
    const angles = [yaw, yaw + 0.58, yaw - 0.58, yaw + 1.55, yaw - 1.55, yaw + Math.PI];
    const farDist = [2.35, 1.95, 1.95, 1.52, 1.52, 2.25];
    let best = null;
    const probeSet = (targets, rayY, maxNormY) => {
      if (!targets.length) return;
      origin.set(x, y + rayY, z);
      for (let a = 0; a < angles.length; a++) {
        dirVec.set(Math.sin(angles[a]), 0, Math.cos(angles[a])).normalize();
        ray.set(origin, dirVec);
        ray.far = farDist[a];
        const hits = ray.intersectObjects(targets, false);
        for (let i = 0; i < hits.length; i++) {
          const h = hits[i];
          if (!h.face) continue;
          mat3.getNormalMatrix(h.object.matrixWorld);
          worldNorm.copy(h.face.normal).applyMatrix3(mat3).normalize();
          if (Math.abs(worldNorm.y) < maxNormY) {
            if (worldNorm.x * dirVec.x + worldNorm.z * dirVec.z > 0) worldNorm.negate();
            if (!best || h.distance < best.dist) {
              best = { dist: h.distance, range: farDist[a], nx: worldNorm.x, nz: worldNorm.z };
            }
            break;
          }
        }
      }
    };
    const solidRayLow = trackId === 'alps' ? 0.72 : 0.42;
    const solidRayHigh = trackId === 'alps' ? 1.15 : 0.78;
    const solidNormMax = trackId === 'alps' ? 0.40 : 0.52;
    probeSet(sTargets, solidRayLow, solidNormMax);
    probeSet(sTargets, solidRayHigh, Math.min(0.48, solidNormMax));
    probeSet(bTargets, 1.55, 0.85);
    return best;
  }

  function checkSweptBarrier(x1, y, z1, x2, z2) {
    // High-speed swept ray prevent tunneling past thin roadblocks or floating chevron arrows
    const dx = x2 - x1, dz = z2 - z1;
    const moveLen = Math.hypot(dx, dz);
    if (moveLen < 0.001) return null;
    const mx = (x1 + x2) * 0.5, mz = (z1 + z2) * 0.5;
    const pad = moveLen * 0.5 + 3.0;
    const bTargets = getCandidates(barrierGrid, mx, mz, pad);
    const sTargets = getCandidates(solidGrid, mx, mz, pad);
    dirVec.set(dx / moveLen, 0, dz / moveLen);
    let best = null;
    const testSweep = (targets, rayY, maxNormY, isBar) => {
      if (!targets.length) return;
      origin.set(x1, y + rayY, z1);
      ray.set(origin, dirVec);
      ray.far = moveLen + 2.05;
      const hits = ray.intersectObjects(targets, false);
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        if (!h.face) continue;
        mat3.getNormalMatrix(h.object.matrixWorld);
        worldNorm.copy(h.face.normal).applyMatrix3(mat3).normalize();
        if (Math.abs(worldNorm.y) < maxNormY) {
          if (worldNorm.x * dirVec.x + worldNorm.z * dirVec.z > 0) worldNorm.negate();
          if (!best || h.distance < best.dist) {
            best = { dist: h.distance, safeDist: Math.max(0, h.distance - 2.05), dirX: dirVec.x, dirZ: dirVec.z, nx: worldNorm.x, nz: worldNorm.z, isBar };
          }
          break;
        }
      }
    };
    const sweepLow = trackId === 'alps' ? 0.72 : 0.42;
    const sweepHigh = trackId === 'alps' ? 1.15 : 0.78;
    const sweepNormMax = trackId === 'alps' ? 0.40 : 0.52;
    testSweep(bTargets, 0.52, 0.85, true);
    testSweep(bTargets, 1.55, 0.85, true);
    testSweep(sTargets, sweepLow, sweepNormMax, false);
    testSweep(sTargets, sweepHigh, Math.min(0.48, sweepNormMax), false);
    return best;
  }

  // Exact verified road-snapped Spawns & Checkpoints for each Sketchfab map
  let spawn = { ...def.fallbackSpawn };
  let checkpoints = [];
  let randomPool = [];

  const fullBox = new THREE.Box3().setFromObject(holder);
  const fullCenter = new THREE.Vector3(), fullSize = new THREE.Vector3();
  fullBox.getCenter(fullCenter); fullBox.getSize(fullSize);

  // Add sparkling blue ocean sheets for island & harbor maps + Neon Night Tokyo lighting & Moon
  if (trackId === 'tahiti') {
    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(4200, 4200),
      new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.16, metalness: 0.25 })
    );
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(150, -0.85, 80);
    sea.receiveShadow = true;
    scene.add(sea);
  } else if (trackId === 'tokyo') {
    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(7500, 7500),
      new THREE.MeshStandardMaterial({ color: 0x0a3b70, emissive: 0x062040, emissiveIntensity: 0.65, roughness: 0.16, metalness: 0.35 })
    );
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(350, -22.7, -350); // Below harbor bridges & below undersea floor where bridges span, never flooding sunken parks!
    sea.receiveShadow = true;
    scene.add(sea);

    // Night Sky Moon + Neon Glow Halo + Rich Night Ambient + City Neon Lights
    const moonGroup = new THREE.Group();
    const moonOrb = new THREE.Mesh(
      new THREE.SphereGeometry(52, 24, 24),
      new THREE.MeshBasicMaterial({ color: 0xfef3c7 })
    );
    const moonHalo = new THREE.Mesh(
      new THREE.SphereGeometry(84, 24, 24),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.22, depthWrite: false })
    );
    moonGroup.add(moonOrb, moonHalo);
    moonGroup.position.set(520, 380, -1600);
    scene.add(moonGroup);

    const nightFill = new THREE.HemisphereLight(0x60a5fa, 0x1e293b, 1.35);
    scene.add(nightFill);
    [
      [90, 22, 1340, 0x38bdf8],
      [90, 22, 300, 0xf472b6],
      [-550, 22, -1080, 0x22d3ee],
      [69, 14, -334, 0xf472b6],
      [950, 26, -1650, 0xfacc15],
      [1170, 58, -900, 0x38bdf8],
      [950, 20, 600, 0xf472b6]
    ].forEach(([lx, ly, lz, col]) => {
      const pl = new THREE.PointLight(col, 950, 520, 1.25);
      pl.position.set(lx, ly, lz);
      scene.add(pl);
    });
  }

  const snapRoadLoop = (rawPts, searchY = 20, roadOnly = true) => rawPts.map((p) => {
    const baseY = p.y ?? searchY;
    let gy = sampleGround(p.x, baseY, p.z, 6.0, roadOnly, false);
    if (gy === null) gy = sampleGround(p.x, baseY, p.z, 80, roadOnly, true);
    if (gy === null) {
      const rTargets = getCandidates(roadGrid, p.x, p.z, 2.5);
      gy = castDownAt(rTargets, p.x, p.z, fullBox.max.y + 40, fullSize.y + 120, fullBox.max.y + 35);
      if (gy === null && !roadOnly) {
        const sTargets = getCandidates(solidGrid, p.x, p.z, 2.0);
        gy = castDownAt(sTargets, p.x, p.z, fullBox.max.y + 40, fullSize.y + 120, fullBox.max.y + 35);
      }
    }
    return gy !== null ? { x: p.x, y: gy, z: p.z } : null;
  }).filter(Boolean);

  let routePoints = [];
  let barcelonaData = null;
  const buildFromRoute = (rawList, gateIndices, defaultSearchY, roadOnly = true) => {
    const snapped = snapRoadLoop(rawList, defaultSearchY, roadOnly);
    if (snapped.length < 2) return;
    routePoints = snapped;
    spawn = {
      x: snapped[0].x, y: snapped[0].y + 0.35, z: snapped[0].z,
      yaw: Math.atan2(snapped[1].x - snapped[0].x, snapped[1].z - snapped[0].z)
    };
    const picked = gateIndices
      .map((idx) => (idx < snapped.length ? { ...snapped[idx], routeIdx: idx } : null))
      .filter(Boolean);
    // Always end the lap/route cleanly back at the Start/Finish line (routeIdx = snapped.length)
    checkpoints = picked.concat([{ x: snapped[0].x, y: snapped[0].y, z: snapped[0].z, routeIdx: snapped.length, isFinish: true }]);
  };

  if (trackId === 'alps') {
    const alpsRaw = [
      { x: 109.8, y: 23.42, z: -179.2 }, { x: -19.3, y: 42.15, z: -198.4 },
      { x: -129.9, y: 67.08, z: -254 }, { x: -295.2, y: 102.92, z: -307 },
      { x: -399.2, y: 119.57, z: -323.8 }, { x: -679, y: 166.08, z: -315.9 },
      { x: -751, y: 174.29, z: -297.9 }, { x: -769, y: 173.42, z: -315.9 },
      { x: -777.6, y: 173.15, z: -330.4 }, { x: -795.6, y: 175.65, z: -276.4 },
      { x: -831.6, y: 200.45, z: -42.4 }, { x: -867.6, y: 209.81, z: 11.6 },
      { x: -892, y: 219.24, z: 20.4 }, { x: -766, y: 231.46, z: 218.4 },
      { x: -751, y: 231.63, z: 219.8 }, { x: -661, y: 241.2, z: 219.8 },
      { x: -517, y: 264, z: 147.8 }, { x: -499, y: 266.6, z: 147.8 },
      { x: -484.6, y: 269.04, z: 134.9 }, { x: -376.6, y: 288.34, z: 170.9 },
      { x: -340.6, y: 313.42, z: 332.9 }, { x: -340.2, y: 315.42, z: 346.5 },
      { x: -178.2, y: 344.55, z: 400.5 }, { x: -106.2, y: 353.69, z: 400.5 },
      { x: -88.8, y: 353.38, z: 401.6 }, { x: 45.4, y: 353, z: 393.9 },
      { x: 327.5, y: 295.11, z: 393.1 }, { x: 457.4, y: 257.5, z: 398.3 },
      { x: 583.4, y: 197.74, z: 326.3 }, { x: 601.4, y: 196.27, z: 308.3 },
      { x: 637.4, y: 182.39, z: 272.3 }, { x: 644.1, y: 173.78, z: 251.1 },
      { x: 824.1, y: 106.79, z: 143.1 }, { x: 832.2, y: 96.37, z: 123.4 },
      { x: 922.2, y: 104.06, z: 15.4 }, { x: 922.2, y: 105.78, z: -20.6 },
      { x: 914, y: 106.49, z: -41.6 }, { x: 842, y: 101.58, z: -167.6 },
      { x: 734, y: 92.31, z: -257.6 }, { x: 730.7, y: 90.44, z: -266 },
      { x: 604.7, y: 57.25, z: -356 }, { x: 586.7, y: 52.74, z: -374 },
      { x: 568.7, y: 49.2, z: -392 }, { x: 568.7, y: 49.15, z: -410 },
      { x: 560, y: 48.01, z: -404.2 }, { x: 540, y: 44.04, z: -360 },
      { x: 480, y: 32.99, z: -345 }, { x: 420, y: 23.07, z: -285 },
      { x: 360, y: 18.75, z: -240 }, { x: 300, y: 16.61, z: -195 },
      { x: 279, y: 16.33, z: -175.2 }
    ];
    buildFromRoute(alpsRaw, [2, 8, 14, 25, 33, 44], 25);
  } else if (trackId === 'tahiti') {
    const tahRaw = [
      { x: 85.6,   y: 0.14,  z: 318.5 },
      { x: -40.0,  y: 0.16,  z: 325.0 },
      { x: -105.0, y: 0.14,  z: 335.0 },
      { x: -230.0, y: 0.09,  z: 335.0 },
      { x: -340.0, y: -0.90, z: 330.0 },
      { x: -375.0, y: -0.15, z: 255.0 },
      { x: -380.0, y: 3.05,  z: 220.0 },
      { x: -350.0, y: 7.66,  z: 180.0 },
      { x: -363.6, y: 8.95,  z: 164.0 }, { x: -335.6, y: 10.13, z: 122.0 },
      { x: -331.4, y: 10.06, z: 122.9 }, { x: -289.4, y: 8.99,  z: 38.9 },
      { x: -289.4, y: 9.84,  z: 24.9 },  { x: -297.8, y: 10.86, z: 12.0 },
      { x: -381.8, y: 21.29, z: -128.0 }, { x: -353.8, y: 22.76, z: -198.0 },
      { x: -339.8, y: 23.16, z: -198.0 }, { x: -339.8, y: 20.07, z: -114.0 },
      { x: -325.8, y: 20.75, z: -100.0 }, { x: -325.6, y: 20.56, z: -86.2 },
      { x: -337.6, y: 20.34, z: -110.2 }, { x: -349.6, y: 19.02, z: -146.2 },
      { x: -313.6, y: 23.10, z: -182.2 }, { x: -289.6, y: 27.12, z: -218.2 },
      { x: -277.6, y: 30.31, z: -254.2 }, { x: -277.6, y: 30.46, z: -290.2 },
      { x: -277.6, y: 31.44, z: -326.2 }, { x: -277.6, y: 31.96, z: -350.2 },
      { x: -253.6, y: 30.72, z: -374.2 }, { x: -229.6, y: 31.74, z: -398.2 },
      { x: -193.6, y: 34.99, z: -398.2 }, { x: -157.6, y: 39.36, z: -374.2 },
      { x: -121.6, y: 43.87, z: -338.2 }, { x: -121.6, y: 46.58, z: -290.2 },
      { x: -121.6, y: 50.18, z: -254.2 }, { x: -121.6, y: 51.48, z: -206.2 },
      { x: -120.0, y: 49.72, z: -175.0 },
      { x: -110.0, y: 45.46, z: -120.0 },
      { x: -100.0, y: 44.74, z: -110.0 },
      { x: -85.0,  y: 44.94, z: -105.0 },
      { x: -10.0,  y: 49.43, z: -125.0 },
      { x: 65.0,   y: 56.15, z: -155.0 },
      { x: 190.0,  y: 59.19, z: -160.0 },
      { x: 240.0,  y: 57.89, z: -160.0 },
      { x: 365.0,  y: 53.40, z: -145.0 },
      { x: 400.0,  y: 51.61, z: -130.0 },
      { x: 520.0,  y: 48.31, z: -80.0 },
      { x: 620.0,  y: 43.25, z: -15.0 },
      { x: 705.0,  y: 36.49, z: 50.0 },
      { x: 765.0,  y: 34.51, z: 110.0 },
      { x: 770.0,  y: 34.31, z: 115.0 },
      { x: 780.0,  y: 33.85, z: 125.0 },
      { x: 770.0,  y: 33.05, z: 140.0 },
      { x: 725.0,  y: 27.14, z: 180.0 },
      { x: 600.0,  y: 28.79, z: 200.0 },
      { x: 490.0,  y: 18.74, z: 125.0 },
      { x: 445.0,  y: 14.09, z: 80.0 },
      { x: 420.0,  y: 14.36, z: 55.0 },
      { x: 350.0,  y: 10.96, z: 145.0 },
      { x: 335.0,  y: 10.70, z: 160.0 },
      { x: 295.0,  y: 8.50,  z: 160.0 },
      { x: 210.0,  y: 1.02,  z: 170.0 },
      { x: 190.0,  y: 1.00,  z: 285.0 },
      { x: 160.3,  y: -0.05, z: 312.4 },
      { x: 104.3,  y: 0.23,  z: 312.4 }
    ];
    buildFromRoute(tahRaw, [2, 13, 36, 46, 51, 57], 15);
  } else if (trackId === 'paris' && !USE_LEGACY_ROUTES) {
    const mapWpList = (wpArr) => (wpArr || []).map(([x, y, z, meshIdx]) => ({
      x, y, z, meshIdx, meshName: resolveRouteMeshName(meshIdx)
    }));
    const cps = RACE_ROUTES.paris.checkpoints;
    const sf = cps[0];
    const sfY = sampleGround(sf.x, sf.y, sf.z, 2.5, false, false) ?? sf.y;
    spawn = { x: sf.x, y: sfY + 0.35, z: sf.z, yaw: sf.yaw };
    const allWps = [];
    for (let i = 0; i < cps.length; i++) {
      const seg = mapWpList(cps[i].wp);
      for (let j = 0; j < seg.length; j++) {
        if (allWps.length && j === 0) {
          const prev = allWps[allWps.length - 1];
          if (Math.hypot(prev.x - seg[j].x, prev.z - seg[j].z) < 0.8 && Math.abs(prev.y - seg[j].y) < 1.5) continue;
        }
        allWps.push(seg[j]);
      }
    }
    routePoints = allWps;
    checkpoints = [
      ...cps.slice(1).map((cp, idx) => ({
        ...cp, gateH: 8, isFinish: false, routeIdx: idx + 1, approachWp: mapWpList(cps[idx].wp)
      })),
      { ...sf, y: sfY, gateH: 8, isFinish: true, routeIdx: cps.length, approachWp: mapWpList(cps[cps.length - 1].wp) }
    ];
  } else if (trackId === 'paris') {
    // 100% barrier-verified Paris Left-Loop: Start (-261, 21) -> Concorde NW -> LEFT Rue Royale -> Madeleine -> Vendome -> Rivoli -> Bastille -> Quai -> West Concorde -> Start
    const parisRaw = [
      { x: -261, y: 28.99, z: 21 },
      { x: -128, y: 29.99, z: 66 },
      { x: -72,  y: 29.95, z: 34 },
      { x: 0,    y: 29.89, z: -38 },
      { x: 60,   y: 29.88, z: -138 },
      { x: 112,  y: 29.71, z: -190 },
      { x: 152,  y: 29.59, z: -222 },
      { x: 252,  y: 29.35, z: -254 },
      { x: 292,  y: 29.27, z: -270 },
      { x: 340,  y: 29.09, z: -278 },
      { x: 476,  y: 28.81, z: -142 },
      { x: 428,  y: 28.23, z: 18 },
      { x: 396,  y: 28.05, z: 50 },
      { x: 340,  y: 27.40, z: 130 },
      { x: 340,  y: 27.35, z: 138 },
      { x: 516,  y: 29.11, z: 238 },
      { x: 558,  y: 24.71, z: 376 },
      { x: 486,  y: 29.62, z: 526 },
      { x: 438,  y: 29.61, z: 634 },
      { x: 288,  y: 29.62, z: 616 },
      { x: 138,  y: 29.44, z: 520 },
      { x: 168,  y: 27.68, z: 412 },
      { x: 20,   y: 29.63, z: 324 },
      { x: -130, y: 29.99, z: 174 },
      { x: -160, y: 30.11, z: 144 },
      { x: -226, y: 30.31, z: 54 }
    ];
    buildFromRoute(parisRaw, [1, 2, 4, 6, 8, 10, 13, 15, 18, 20, 22, 24], 29, false);
  } else if (trackId === 'barcelona' && !USE_LEGACY_ROUTES) {
    const bData = RACE_ROUTES.barcelona;
    const start = bData.start;
    const startY = sampleGround(start.x, start.y, start.z, 2.5, false, false) ?? start.y;
    spawn = { x: start.x, y: startY + 0.35, z: start.z, yaw: start.yaw };
    const barMaster = (bData.master || []).map(([x, y, z, progressM, meshIdx]) => ({
      x, y, z, progressM, meshIdx, meshName: resolveRouteMeshName(meshIdx)
    }));
    routePoints = barMaster;
    randomPool = (bData.candidates || []).map((c) => ({ ...c, gateH: 8, isFinish: c.sec === 10 }));
    barcelonaData = {
      start: { x: start.x, y: startY, z: start.z, yaw: start.yaw, progressM: 0 },
      master: barMaster,
      candidates: randomPool
    };
    const bFallback = randomPool.filter((c) => c.id.endsWith('B'));
    checkpoints = bFallback.map((c, idx) => {
      const prev = idx === 0 ? barcelonaData.start : bFallback[idx - 1];
      const prevS = idx === 0 ? 0 : prev.s;
      const sub = barMaster.filter((w) => w.progressM > prevS && w.progressM < c.s);
      return {
        ...c,
        gateH: 8,
        isFinish: idx === bFallback.length - 1,
        approachWp: [{ x: prev.x, y: prev.y, z: prev.z }, ...sub, { x: c.x, y: c.y, z: c.z }]
      };
    });
  } else if (trackId === 'barcelona') {
    const barRaw = [
      { x: 142.5, y: 17.08, z: 291.5 }, { x: 160.2, y: 17.07, z: 309.2 },
      { x: 336.6, y: 16.19, z: 390.5 }, { x: 498.6, y: 15.34, z: 390.5 },
      { x: 516.6, y: 15.88, z: 408.5 }, { x: 536.7, y: 15.94, z: 415.6 },
      { x: 600.5, y: 13.78, z: -117.4 }, { x: 492.5, y: 13.77, z: -207.4 },
      { x: 456.5, y: 13.9, z: -243.4 }, { x: 420.5, y: 18.21, z: -405.4 },
      { x: 402.5, y: 17.26, z: -423.4 }, { x: 390, y: 15.51, z: -440 },
      { x: 210, y: 11.81, z: -512 }, { x: 48, y: 11.71, z: -494 },
      { x: -60, y: 9.97, z: -440 }, { x: -78, y: 9.83, z: -440 },
      { x: -96, y: 8.75, z: -458 }, { x: -186, y: 8.74, z: -458 },
      { x: -205, y: 10.36, z: -440 }, { x: -457, y: 6.73, z: -422 },
      { x: -781, y: 17.89, z: -422 }, { x: -800, y: 17.97, z: -405 },
      { x: -836, y: 17.76, z: -243 }, { x: -782, y: 17.76, z: -189 },
      { x: -692, y: 17.07, z: -171 }, { x: -584, y: 17.47, z: -117 },
      { x: -566, y: 13.43, z: -99 }, { x: -555, y: 13.43, z: -90 },
      { x: -87, y: 17.29, z: 144 }, { x: -65, y: 17.27, z: 155 },
      { x: -29, y: 17.25, z: 173 }, { x: 133, y: 15.96, z: 281 }
    ];
    buildFromRoute(barRaw, [2, 6, 18, 21, 29], 16);
    const barPoolRaw = [
      { x: -800, y: 17.97, z: -405 },
      { x: 390,  y: 15.51, z: -440 },
      { x: -205, y: 10.36, z: -440 },
      { x: -310, y: 13.43, z: 50 },
      { x: 160,  y: 12.00, z: -440 },
      { x: 600,  y: 13.78, z: -125 },
      { x: -600, y: 9.70,  z: -415 },
      { x: -555, y: 13.43, z: -90 },
      { x: 250,  y: 17.75, z: -195 },
      { x: -65,  y: 17.27, z: 155 },
      { x: 336.6, y: 16.19, z: 390.5 },
      { x: -454.9, y: 17.63, z: -83.2 }
    ];
    randomPool = snapRoadLoop(barPoolRaw, 16, true);
  } else if (trackId === 'tokyo' && !USE_LEGACY_ROUTES) {
    const mapWpList = (wpArr) => (wpArr || []).map(([x, y, z, meshIdx]) => ({
      x, y, z, meshIdx, meshName: resolveRouteMeshName(meshIdx)
    }));
    const cps = RACE_ROUTES.tokyo.checkpoints;
    const sf = cps[0];
    const sfY = sampleGround(sf.x, sf.y, sf.z, 2.5, false, false) ?? sf.y;
    spawn = { x: sf.x, y: sfY + 0.35, z: sf.z, yaw: sf.yaw };
    const allWps = [];
    for (let i = 0; i < cps.length; i++) {
      const seg = mapWpList(cps[i].wp);
      for (let j = 0; j < seg.length; j++) {
        if (allWps.length && j === 0) {
          const prev = allWps[allWps.length - 1];
          if (Math.hypot(prev.x - seg[j].x, prev.z - seg[j].z) < 0.8 && Math.abs(prev.y - seg[j].y) < 1.5) continue;
        }
        allWps.push(seg[j]);
      }
    }
    routePoints = allWps;
    checkpoints = [
      ...cps.slice(1).map((cp, idx) => ({
        ...cp, gateH: 8, isFinish: false, routeIdx: idx + 1, approachWp: mapWpList(cps[idx].wp)
      })),
      { ...sf, y: sfY, gateH: 8, isFinish: true, routeIdx: cps.length, approachWp: mapWpList(cps[cps.length - 1].wp) }
    ];
  } else if (trackId === 'tokyo') {
    // Full-city Tokyo Drift highway circuit: Ginza -> Shinjuku -> Undersea -> Rainbow Bridge -> Docks Loop -> Ground Return -> Finish
    const tokRaw = [
      { x: 90,   y: -0.09,  z: 1340 },
      { x: 90,   y: -0.09,  z: 1100 },
      { x: 90,   y: -0.09,  z: 1080 },
      { x: 90,   y: -0.09,  z: 1056 },
      { x: 90,   y: -0.09,  z: 720 },
      { x: 134,  y: -0.09,  z: 520 },
      { x: 118,  y: 0,      z: 320 },
      { x: 62,   y: 0.01,   z: 120 },
      { x: 6,    y: 0.01,   z: -80 },
      { x: -50,  y: -0.09,  z: -200 },
      { x: -122, y: 0,      z: -272 },
      { x: -170, y: -0.04,  z: -560 },
      { x: -194, y: -0.05,  z: -608 },
      { x: -210, y: -0.02,  z: -620 },
      { x: -402, y: 0,      z: -812 },
      { x: -570, y: -0.01,  z: -860 },
      { x: -590, y: 0.03,   z: -860 },
      { x: -662, y: -0.02,  z: -932 },
      { x: -662, y: 0.02,   z: -1028 },
      { x: -590, y: -0.09,  z: -1100 },
      { x: -570, y: 0.01,   z: -1120 },
      { x: -402, y: -0.15,  z: -1072 },
      { x: -282, y: -0.02,  z: -1144 },
      { x: -210, y: -2.16,  z: -1216 },
      { x: -190, y: -3.82,  z: -1240 },
      { x: 90,   y: -15.26, z: -1240 },
      { x: 234,  y: -14.64, z: -1240 },
      { x: 426,  y: -5.98,  z: -1360 },
      { x: 450,  y: -3.85,  z: -1360 },
      { x: 762,  y: 6.93,   z: -1624 },
      { x: 930,  y: 14.68,  z: -1690 },
      { x: 1050, y: 21.72,  z: -1630 },
      { x: 1125, y: 31.21,  z: -1505 },
      { x: 1165, y: 36.35,  z: -1405 },
      { x: 1170, y: 37.78,  z: -1380 },
      { x: 1170, y: 45.45,  z: -1130 },
      { x: 1170, y: 49.38,  z: -900 },
      { x: 1194, y: 37.84,  z: -276 },
      { x: 1218, y: 32.59,  z: -228 },
      { x: 1210, y: 29.37,  z: -200 },
      { x: 1186, y: 18.41,  z: -56 },
      { x: 970,  y: 3.49,   z: 160 },
      { x: 946,  y: 2.85,   z: 208 },
      { x: 950,  y: 2.61,   z: 240 },
      { x: 830,  y: 0,      z: 552 },
      { x: 870,  y: 0.15,   z: 412 },
      { x: 934,  y: 2.83,   z: 220 },
      { x: 974,  y: 3.72,   z: 156 },
      { x: 1070, y: 9.16,   z: 60 },
      { x: 1090, y: 10.44,  z: 40 },
      { x: 1186, y: 18.41,  z: -56 },
      { x: 1210, y: 29.37,  z: -200 },
      { x: 1186, y: 39.18,  z: -440 },
      { x: 1186, y: 49.34,  z: -920 },
      { x: 1170, y: 49.24,  z: -940 },
      { x: 1170, y: 33.43,  z: -1468 },
      { x: 1002, y: 17.71,  z: -1684 },
      { x: 954,  y: 15.70,  z: -1684 },
      { x: 930,  y: 14.66,  z: -1680 },
      { x: 786,  y: 7.84,   z: -1632 },
      { x: 402,  y: -8.24,  z: -1344 },
      { x: 162,  y: -14.59, z: -1224 },
      { x: 66,   y: -15.60, z: -1248 },
      { x: 50,   y: -15.24, z: -1240 },
      { x: -190, y: -3.82,  z: -1240 },
      { x: -382, y: -0.10,  z: -1072 },
      { x: -550, y: -0.05,  z: -1120 },
      { x: -570, y: 0.01,   z: -1120 },
      { x: -666, y: 0.03,   z: -1024 },
      { x: -666, y: 0,      z: -928 },
      { x: -570, y: 0.01,   z: -856 },
      { x: -402, y: 0.01,   z: -808 },
      { x: -210, y: -0.01,  z: -616 },
      { x: -138, y: -0.02,  z: -448 },
      { x: -138, y: -0.01,  z: -380 },
      { x: -90,  y: -0.12,  z: -236 },
      { x: -2,   y: 0.01,   z: -124 },
      { x: 38,   y: 0.01,   z: 36 },
      { x: 78,   y: -0.09,  z: 196 },
      { x: 118,  y: 0,      z: 320 },
      { x: 134,  y: -0.09,  z: 520 },
      { x: 86,   y: -0.09,  z: 720 },
      { x: 90,   y: -0.09,  z: 1020 }
    ];
    buildFromRoute(tokRaw, [7, 17, 33, 44, 53, 68, 77, 82], 0);
  } else if (trackId === 'la') {
    // Full 360-degree Los Angeles city circle traced cleanly from CENTER_ROUTE on drivable roads
    const laRaw = [
      { x: -670.8, y: 56.94, z: 314.5 }, { x: -516.9, y: 54.48, z: 370 },
      { x: -347.6, y: 54.48, z: 476.6 }, { x: -285.3, y: 52.82, z: 631 },
      { x: -39.8, y: 56.29, z: 709.5 }, { x: 120.2, y: 56.83, z: 769.5 },
      { x: 180.2, y: 56.83, z: 809.5 }, { x: 191.1, y: 56.83, z: 818.9 },
      { x: 304.3, y: 55.42, z: 841.6 }, { x: 400, y: 56.05, z: 815.3 },
      { x: 567.5, y: 37.02, z: 678.4 }, { x: 774.1, y: 37.02, z: 456.6 },
      { x: 903.6, y: 37.01, z: 246.1 }, { x: 858.9, y: 37.01, z: 50.3 },
      { x: 680.9, y: 37.02, z: -144.6 }, { x: 432.3, y: 50.52, z: -241.8 },
      { x: 245.5, y: 56.16, z: -329.9 }, { x: 213, y: 56.83, z: -622 },
      { x: 79.3, y: 57.19, z: -770.2 }, { x: -179.7, y: 61.75, z: -919.6 },
      { x: -362.9, y: 85.2, z: -1050.3 }, { x: -580.2, y: 120.53, z: -1000 },
      { x: -712.6, y: 154.28, z: -844.7 }, { x: -736.1, y: 150, z: -657.8 },
      { x: -698.1, y: 121.6, z: -442.6 }, { x: -818, y: 79.78, z: -232 },
      { x: -998, y: 71.84, z: -52 }, { x: -999.6, y: 71.63, z: -26.7 },
      { x: -999.7, y: 56.77, z: 104.5 }, { x: -939.7, y: 56.77, z: 204.5 },
      { x: -879.7, y: 56.14, z: 264.5 }, { x: -863.6, y: 55.69, z: 262.9 }
    ];
    buildFromRoute(laRaw, [4, 11, 16, 20, 23, 27], 56);
  }

  // Last-resort safety guarantee: scan loaded roadMeshes directly if any checkpoints missed
  if (checkpoints.length < 2 && roadMeshes.length >= 2) {
    const autoPts = [];
    const step = Math.max(1, Math.floor(roadMeshes.length / 10));
    const c = new THREE.Vector3();
    for (let i = 0; i < roadMeshes.length; i += step) {
      const b = new THREE.Box3().setFromObject(roadMeshes[i]);
      b.getCenter(c);
      const hy = castDownAt([roadMeshes[i]], c.x, c.z, b.max.y + 20, b.max.y - b.min.y + 40, b.max.y + 10);
      if (hy !== null) autoPts.push({ x: c.x, y: hy, z: c.z });
    }
    if (autoPts.length >= 2) {
      routePoints = autoPts;
      spawn = {
        x: autoPts[0].x, y: autoPts[0].y + 0.35, z: autoPts[0].z,
        yaw: Math.atan2(autoPts[1].x - autoPts[0].x, autoPts[1].z - autoPts[0].z)
      };
      checkpoints = autoPts.slice(1).map((p, idx) => ({ ...p, routeIdx: idx + 1 }));
    }
  }

  const allY = [spawn.y, ...checkpoints.map((c) => c.y)];
  const minSafeY = Math.min(...allY) - 45;
  const rCenter = new THREE.Vector3(), rSize = new THREE.Vector3();
  if (!roadBox.isEmpty()) {
    roadBox.getCenter(rCenter);
    roadBox.getSize(rSize);
  } else {
    rCenter.copy(fullCenter);
    rSize.copy(fullSize);
  }

  const bounds = {
    cx: rCenter.x,
    cz: rCenter.z,
    span: Math.max(360, Math.max(rSize.x, rSize.z) * 1.10)
  };
  const roadBounds = !roadBox.isEmpty()
    ? { minX: roadBox.min.x - 18, maxX: roadBox.max.x + 18, minZ: roadBox.min.z - 18, maxZ: roadBox.max.z + 18 }
    : { minX: fullBox.min.x + 6, maxX: fullBox.max.x - 6, minZ: fullBox.min.z + 6, maxZ: fullBox.max.z - 6 };

  // Render high-resolution top-down road map directly from real 3D GLB geometry covering 100% of track
  let minimapCanvas = null;
  if (typeof document !== 'undefined') {
    const MS = 512;
    minimapCanvas = document.createElement('canvas');
    minimapCanvas.width = MS; minimapCanvas.height = MS;
    const mc = minimapCanvas.getContext('2d');
    mc.clearRect(0, 0, MS, MS);

    const rs = (MS * 0.86) / bounds.span;
    const px = (x) => MS * 0.5 + (x - bounds.cx) * rs;
    const pz = (z) => MS * 0.5 + (z - bounds.cz) * rs;
    const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();

    const drawMeshesTris = (meshes, fillCol, strokeCol, lineW) => {
      mc.fillStyle = fillCol;
      mc.strokeStyle = strokeCol;
      mc.lineWidth = lineW;
      mc.lineJoin = 'round';
      mc.beginPath();
      for (let mi = 0; mi < meshes.length; mi++) {
        const mesh = meshes[mi];
        const geo = mesh.geometry;
        const pos = geo && geo.attributes && geo.attributes.position;
        if (!pos) continue;
        const idx = geo.index;
        const m4 = mesh.matrixWorld;
        const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
        const step = triCount > 6000 ? 2 : 1;
        for (let t = 0; t < triCount; t += step) {
          const i0 = idx ? idx.getX(t * 3) : t * 3;
          const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
          v0.fromBufferAttribute(pos, i0).applyMatrix4(m4);
          v1.fromBufferAttribute(pos, i1).applyMatrix4(m4);
          v2.fromBufferAttribute(pos, i2).applyMatrix4(m4);
          const x0 = px(v0.x), z0 = pz(v0.z);
          const x1 = px(v1.x), z1 = pz(v1.z);
          const x2 = px(v2.x), z2 = pz(v2.z);
          if (Math.max(x0, x1, x2) < -10 || Math.min(x0, x1, x2) > MS + 10) continue;
          if (Math.max(z0, z1, z2) < -10 || Math.min(z0, z1, z2) > MS + 10) continue;
          mc.moveTo(x0, z0); mc.lineTo(x1, z1); mc.lineTo(x2, z2); mc.closePath();
        }
      }
      mc.fill();
      if (lineW > 0) mc.stroke();
    };

    // Draw outer dark asphalt outline + crisp inner road surface directly from actual road geometry
    const targetMeshes = minimapRoadMeshes.length ? minimapRoadMeshes : roadMeshes;
    drawMeshesTris(targetMeshes, '#475569', '#1e293b', 5.2);
    drawMeshesTris(targetMeshes, '#cbd5e1', '#cbd5e1', 1.4);

    // Draw Start/Finish checkered marker across spawn position
    mc.save();
    mc.translate(px(spawn.x), pz(spawn.z));
    mc.rotate(-spawn.yaw);
    for (let s = -4; s < 4; s++) {
      mc.fillStyle = s % 2 === 0 ? '#22c55e' : '#ffffff';
      mc.fillRect(s * 3.8, -4.5, 3.8, 9);
    }
    mc.restore();
  }

  return {
    def,
    spawn,
    minSafeY,
    checkpoints,
    randomPool,
    barcelonaData,
    raceRouteData: RACE_ROUTES[trackId] || null,
    useLegacyRoutes: USE_LEGACY_ROUTES,
    routePoints: routePoints.length ? routePoints : [spawn].concat(checkpoints),
    roadPoints: routePoints.length ? routePoints : [spawn].concat(checkpoints),
    minimapCanvas,
    bounds,
    roadBox,
    roadBounds,
    physicsSurfaces,
    sampleGround,
    isOnRamp,
    checkWallHit,
    checkSweptBarrier
  };
}
