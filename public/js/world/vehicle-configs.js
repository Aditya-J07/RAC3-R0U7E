/**
 * Authoritative Per-Car Vehicle Configurations, Calibration & Driving Presets
 *
 * Coordinate convention (Three.js + Rapier3D chassis local space):
 *   +X = Left side of vehicle
 *   +Y = Up (roof)
 *   +Z = Forward (nose)
 *   Suspension cast direction = (0, -1, 0)
 *   Wheel axle axis           = (-1, 0, 0)
 *
 * Notes on variants & Balance of Performance (BoP):
 * - Bodywork/widebody kits (Audi R8 LB-Works, Toyota Supra Tamon) do NOT add unrealistic engine power;
 *   R8 uses 2nd-gen 5.2L V10 Quattro baseline and Supra uses A80 3.0L 2JZ-GTE RWD baseline.
 * - GT2/GT3 race cars (BMW M3 GT2, BMW M4 GT3, Mercedes-AMG GT3 & '20) use variable BoP-style outputs.
 * - Gear ratios are clearly labeled provisional game-tuned ratios matched to each engine's torque curve,
 *   real gear count/type, and target top speed on the available tracks.
 */

export const SURFACE_DEFS = {
  dry_asphalt:  { id: 'dry_asphalt',  label: 'Dry Asphalt',          mu: 1.06, latScale: 1.00, rollingDrag: 0.015, soundSurface: 'asphalt', particle: null },
  cold_asphalt: { id: 'cold_asphalt', label: 'Cold Mountain Tarmac', mu: 0.94, latScale: 0.90, rollingDrag: 0.018, soundSurface: 'asphalt', particle: 'snow' },
  wet_asphalt:  { id: 'wet_asphalt',  label: 'Wet Asphalt',          mu: 0.84, latScale: 0.88, rollingDrag: 0.020, soundSurface: 'asphalt', particle: 'spray' },
  concrete:     { id: 'concrete',     label: 'Concrete',             mu: 1.00, latScale: 0.96, rollingDrag: 0.016, soundSurface: 'asphalt', particle: null },
  bridge:       { id: 'bridge',       label: 'Bridge Deck',          mu: 1.01, latScale: 0.97, rollingDrag: 0.016, soundSurface: 'asphalt', particle: null },
  ramp:         { id: 'ramp',         label: 'Stunt Ramp',           mu: 1.04, latScale: 0.95, rollingDrag: 0.014, soundSurface: 'asphalt', particle: null },
  snow:         { id: 'snow',         label: 'Packed Snow',          mu: 0.80, latScale: 0.78, rollingDrag: 0.028, soundSurface: 'gravel',  particle: 'snow' },
  gravel:       { id: 'gravel',       label: 'Gravel',               mu: 0.78, latScale: 0.75, rollingDrag: 0.030, soundSurface: 'gravel',  particle: 'dust' },
  dirt:         { id: 'dirt',         label: 'Dirt / Mud',           mu: 0.72, latScale: 0.70, rollingDrag: 0.036, soundSurface: 'gravel',  particle: 'dust' },
  grass:        { id: 'grass',        label: 'Grass',                mu: 0.60, latScale: 0.62, rollingDrag: 0.052, soundSurface: 'gravel',  particle: 'dust' }
};

export const DRIVING_MODES = {
  normal: {
    id: 'normal',
    label: 'Normal',
    steerRiseRate: 5.5,
    steerReturnRate: 10.5,
    throttleRiseRate: 8.5,
    countersteerAssist: 0.42,
    countersteerStartDeg: 11.5,
    absEnabled: true,
    tcEnabled: true,
    stabilityAssist: 0.52,
    escStartDeg: 11.8,
    yawDamping: 0.36,
    gripScale: 1.38,
    rearGripBias: 1.21,
    frontGripBias: 1.00,
    driftEntryDeg: 13.5
  },
  simulation: {
    id: 'simulation',
    label: 'Simulation',
    steerRiseRate: 6.8,
    steerReturnRate: 11.5,
    throttleRiseRate: 14.0,
    countersteerAssist: 0.14,
    countersteerStartDeg: 18.0,
    absEnabled: false,
    tcEnabled: false,
    stabilityAssist: 0.14,
    escStartDeg: 22.0,
    yawDamping: 0.16,
    gripScale: 1.18,
    rearGripBias: 1.10,
    frontGripBias: 0.96,
    driftEntryDeg: 10.0
  }
};

// Interpolate engine torque (Nm) from a 6-point RPM curve
export function evalTorqueCurve(curve, rpm) {
  if (!curve || !curve.length) return 300;
  if (rpm <= curve[0][0]) return curve[0][1];
  for (let i = 0; i < curve.length - 1; i++) {
    const [r0, t0] = curve[i];
    const [r1, t1] = curve[i + 1];
    if (rpm <= r1) {
      const u = (rpm - r0) / Math.max(1, r1 - r0);
      return t0 + (t1 - t0) * u;
    }
  }
  return curve[curve.length - 1][1];
}

export const VEHICLE_CONFIGS = {
  jesko: {
    id: 'jesko',
    name: 'Koenigsegg Jesko Carbon',
    shortName: 'Koenigsegg Jesko',
    tag: '5.0L Twin-Turbo V8 · 9-Speed LST · Carbon Fiber',
    variantNote: 'Carbon Fiber hypercar (1,600 PS E85, 1,500 Nm, 1,420 kg) — Beat Try Hard AI on all 6 maps to unlock',
    topSpeedKmh: 483,
    mass: 1420,
    comOffset: [0, -0.18, -0.06], // ultra-low CoG carbon monocoque, mid-rear V8
    inertia: [2150, 2380, 580],
    glb: {
      url: '/assets/racing/cars/koenigsegg_jesko.glb',
      targetLength: 4.61, rotY: 0,
      halfExtents: [0.98, 0.27, 2.24], chassisColliderYOffset: -0.05,
      frontZ: 1.294, rearZ: -1.409, halfTrackF: 0.844, halfTrackR: 0.834,
      hardPointY: -0.02, radiusF: 0.351, radiusR: 0.376, restLength: 0.34, maxTravel: 0.20,
      stiffness: 40, compression: 4.9, relaxation: 5.5, antiRoll: 2800
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.28, gearCount: 9, gearboxType: '9-Speed LST',
      ratios: [3.85, 2.75, 2.06, 1.60, 1.28, 1.04, 0.86, 0.72, 0.61], reverseRatio: -3.20, finalDrive: 3.15,
      shiftTime: 0.03, efficiency: 0.94, lsdLockPower: 0.62, lsdLockCoast: 0.38,
      idleRpm: 1000, redlineRpm: 8500,
      torqueCurve: [[1000, 720], [2700, 1280], [5100, 1500], [6800, 1480], [7800, 1380], [8500, 1220]]
    },
    tyres: {
      muPeak: 1.42, latGrip: 1.72, slipPeakDeg: 11.5, slidePlateau: 0.86,
      brakeTorque: 15600, brakeBiasFront: 0.58, aeroCdA: 0.56, downforceClA: 1.15,
      maxSteerRad: 0.43, highSpeedSteerScale: 0.46, driftBias: 0.34
    },
    ratings: { speed: 100, accel: 100, cornering: 98, drift: 76, launch: 100, braking: 98 },
    unlockRequirement: {
      type: 'beat_tryhard_all_maps',
      label: 'Beat Try Hard AI on all 6 maps'
    }
  },

  veyron: {
    id: 'veyron',
    name: 'Bugatti Veyron 16.4',
    shortName: 'Bugatti Veyron',
    tag: '8.0L W16 Quad-Turbo · AWD · 7-DCT',
    variantNote: '16.4 Grand Touring hypercar (1,001 PS, 1,250 Nm baseline)',
    topSpeedKmh: 407,
    mass: 1888,
    comOffset: [0, -0.16, -0.05], // mid-mounted W16 slightly rear bias (45/55)
    inertia: [2950, 3150, 760],
    glb: {
      url: '/assets/racing/cars/bugatti_veyron.glb',
      targetLength: 4.46, rotY: 0,
      halfExtents: [0.96, 0.28, 2.16], chassisColliderYOffset: -0.06,
      frontZ: 1.28, rearZ: -1.28, halfTrackF: 0.74, halfTrackR: 0.75,
      hardPointY: -0.03, radiusF: 0.34, radiusR: 0.34, restLength: 0.34, maxTravel: 0.20,
      stiffness: 36, compression: 4.6, relaxation: 5.2, antiRoll: 2400
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.35, gearCount: 7, gearboxType: '7-Speed DCT',
      ratios: [3.64, 2.38, 1.72, 1.28, 0.99, 0.79, 0.65], reverseRatio: -3.10, finalDrive: 3.12,
      shiftTime: 0.06, efficiency: 0.91, lsdLockPower: 0.55, lsdLockCoast: 0.35,
      idleRpm: 950, redlineRpm: 6700,
      torqueCurve: [[1000, 620], [2200, 1250], [4000, 1250], [5500, 1220], [6200, 1140], [6700, 980]]
    },
    tyres: {
      muPeak: 1.24, latGrip: 1.48, slipPeakDeg: 10.5, slidePlateau: 0.80,
      brakeTorque: 12800, brakeBiasFront: 0.60, aeroCdA: 0.67, downforceClA: 0.58,
      maxSteerRad: 0.40, highSpeedSteerScale: 0.42, driftBias: 0.30
    },
    ratings: { speed: 100, accel: 98, cornering: 75, drift: 30, launch: 98, braking: 88 }
  },

  aventador: {
    id: 'aventador',
    name: 'Lamborghini Aventador LP700-4',
    shortName: 'Lamborghini Aventador',
    tag: '6.5L NA V12 · AWD · 7-ISR',
    variantNote: 'LP700-4 AWD (700 PS, single-clutch ISR shift punch)',
    topSpeedKmh: 350,
    mass: 1575,
    comOffset: [0, -0.17, -0.10], // mid-engine 43/57
    inertia: [2550, 2750, 640],
    glb: {
      url: '/assets/racing/cars/lamborghini_aventador.glb',
      targetLength: 4.78, rotY: 0,
      halfExtents: [1.02, 0.27, 2.30], chassisColliderYOffset: -0.06,
      frontZ: 1.24, rearZ: -1.45, halfTrackF: 0.83, halfTrackR: 0.83,
      hardPointY: -0.03, radiusF: 0.34, radiusR: 0.355, restLength: 0.34, maxTravel: 0.20,
      stiffness: 36, compression: 4.6, relaxation: 5.2, antiRoll: 2600
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.30, gearCount: 7, gearboxType: '7-Speed ISR',
      ratios: [3.91, 2.44, 1.75, 1.32, 1.03, 0.84, 0.70], reverseRatio: -3.20, finalDrive: 2.98,
      shiftTime: 0.17, efficiency: 0.90, lsdLockPower: 0.65, lsdLockCoast: 0.40,
      idleRpm: 1100, redlineRpm: 8500,
      torqueCurve: [[1200, 420], [3500, 590], [5500, 690], [7200, 660], [8200, 610], [8500, 540]]
    },
    tyres: {
      muPeak: 1.22, latGrip: 1.54, slipPeakDeg: 10.5, slidePlateau: 0.82,
      brakeTorque: 12000, brakeBiasFront: 0.62, aeroCdA: 0.68, downforceClA: 0.62,
      maxSteerRad: 0.41, highSpeedSteerScale: 0.40, driftBias: 0.45
    },
    ratings: { speed: 95, accel: 93, cornering: 83, drift: 45, launch: 96, braking: 88 }
  },

  ferrari: {
    id: 'ferrari',
    name: 'Ferrari F8 Tributo',
    shortName: 'Ferrari F8 Tributo',
    tag: '3.9L Twin-Turbo V8 · RWD · 7-DCT',
    variantNote: 'Mid-engine RWD V8 (720 CV, 770 Nm baseline)',
    topSpeedKmh: 340,
    mass: 1435,
    comOffset: [0, -0.17, -0.14], // agile 42/58 mid-engine
    inertia: [2180, 2380, 560],
    glb: {
      url: '/assets/racing/cars/ferrari_f8_tributo.glb',
      targetLength: 4.61, rotY: 0,
      halfExtents: [1.02, 0.27, 2.22], chassisColliderYOffset: -0.06,
      frontZ: 1.16, rearZ: -1.50, halfTrackF: 0.84, halfTrackR: 0.81,
      hardPointY: -0.03, radiusF: 0.342, radiusR: 0.347, restLength: 0.34, maxTravel: 0.20,
      stiffness: 37, compression: 4.7, relaxation: 5.4, antiRoll: 2800
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 7, gearboxType: '7-Speed DCT',
      ratios: [3.45, 2.32, 1.71, 1.32, 1.04, 0.84, 0.69], reverseRatio: -3.00, finalDrive: 3.35,
      shiftTime: 0.055, efficiency: 0.92, lsdLockPower: 0.58, lsdLockCoast: 0.35,
      idleRpm: 1050, redlineRpm: 8000,
      torqueCurve: [[1200, 480], [3250, 770], [5000, 755], [6800, 710], [7750, 645], [8000, 580]]
    },
    tyres: {
      muPeak: 1.32, latGrip: 1.72, slipPeakDeg: 11.5, slidePlateau: 0.86,
      brakeTorque: 12800, brakeBiasFront: 0.61, aeroCdA: 0.67, downforceClA: 0.72,
      maxSteerRad: 0.40, highSpeedSteerScale: 0.37, driftBias: 0.72
    },
    ratings: { speed: 94, accel: 94, cornering: 96, drift: 72, launch: 85, braking: 95 }
  },

  amg2020: {
    id: 'amg2020',
    name: "Mercedes-AMG GT3 '20",
    shortName: "Mercedes AMG GT3 '20",
    tag: '6.2L NA V8 Evo (BoP) · RWD · 6-Seq',
    variantNote: '2020 GT3 Evo (BoP-variable; modest precision & brake refinement)',
    topSpeedKmh: 292,
    mass: 1300,
    comOffset: [0, -0.18, 0.04],
    inertia: [2160, 2360, 510],
    glb: {
      url: '/assets/racing/cars/mercedes_amg_gt3_2020.glb',
      targetLength: 4.75, rotY: 0,
      halfExtents: [0.99, 0.28, 2.28], chassisColliderYOffset: -0.06,
      frontZ: 1.40, rearZ: -1.24, halfTrackF: 0.87, halfTrackR: 0.87,
      hardPointY: -0.03, radiusF: 0.344, radiusR: 0.358, restLength: 0.33, maxTravel: 0.18,
      stiffness: 41, compression: 5.1, relaxation: 5.7, antiRoll: 3350
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 6, gearboxType: '6-Speed Sequential',
      ratios: [3.26, 2.28, 1.74, 1.37, 1.12, 0.94], reverseRatio: -2.90, finalDrive: 3.48,
      shiftTime: 0.07, efficiency: 0.92, lsdLockPower: 0.48, lsdLockCoast: 0.45,
      idleRpm: 1200, redlineRpm: 7700,
      torqueCurve: [[1200, 425], [3200, 565], [5200, 632], [6600, 608], [7400, 575], [7700, 520]]
    },
    tyres: {
      muPeak: 1.40, latGrip: 1.76, slipPeakDeg: 10.5, slidePlateau: 0.78,
      brakeTorque: 13300, brakeBiasFront: 0.62, aeroCdA: 0.92, downforceClA: 1.42,
      maxSteerRad: 0.42, highSpeedSteerScale: 0.43, driftBias: 0.35
    },
    ratings: { speed: 85, accel: 85, cornering: 96, drift: 35, launch: 86, braking: 96 }
  },

  r8: {
    id: 'r8',
    name: 'Audi R8 LB-Works',
    shortName: 'Audi R8 LB-Works',
    tag: '5.2L V10 Quattro · AWD · 7-DCT',
    variantNote: '2nd-Gen R8 V10 Quattro (610 PS baseline; LB-Works bodywork does not alter engine power)',
    topSpeedKmh: 325,
    mass: 1595,
    comOffset: [0, -0.17, -0.09],
    inertia: [2450, 2650, 630],
    glb: {
      url: '/assets/racing/cars/audi_r8_lbworks.glb',
      targetLength: 4.45, rotY: 0,
      halfExtents: [0.96, 0.27, 2.15], chassisColliderYOffset: -0.06,
      frontZ: 1.19, rearZ: -1.44, halfTrackF: 0.83, halfTrackR: 0.84,
      hardPointY: -0.03, radiusF: 0.332, radiusR: 0.335, restLength: 0.33, maxTravel: 0.20,
      stiffness: 36, compression: 4.6, relaxation: 5.2, antiRoll: 2650
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.25, gearCount: 7, gearboxType: '7-Speed S tronic DCT',
      ratios: [3.58, 2.38, 1.74, 1.33, 1.05, 0.86, 0.72], reverseRatio: -3.05, finalDrive: 3.38,
      shiftTime: 0.06, efficiency: 0.91, lsdLockPower: 0.55, lsdLockCoast: 0.35,
      idleRpm: 1050, redlineRpm: 8700,
      torqueCurve: [[1200, 380], [3800, 495], [6500, 560], [7800, 540], [8400, 505], [8700, 455]]
    },
    tyres: {
      muPeak: 1.26, latGrip: 1.58, slipPeakDeg: 10.5, slidePlateau: 0.82,
      brakeTorque: 12100, brakeBiasFront: 0.61, aeroCdA: 0.72, downforceClA: 0.72,
      maxSteerRad: 0.41, highSpeedSteerScale: 0.40, driftBias: 0.55
    },
    ratings: { speed: 91, accel: 91, cornering: 87, drift: 55, launch: 96, braking: 89 }
  },

  bmwm4: {
    id: 'bmwm4',
    name: 'BMW M4 GT3',
    shortName: 'BMW M4 GT3',
    tag: '3.0L Twin-Turbo I6 (BoP) · RWD · 6-Seq',
    variantNote: '2022 GT3 racer (BoP-variable output; benchmark circuit grip & braking)',
    topSpeedKmh: 290,
    mass: 1290,
    comOffset: [0, -0.18, 0.04],
    inertia: [2220, 2480, 500],
    glb: {
      url: '/assets/racing/cars/bmw_m4_gt3.glb',
      targetLength: 4.65, rotY: 0,
      halfExtents: [0.94, 0.28, 2.24], chassisColliderYOffset: -0.06,
      frontZ: 1.45, rearZ: -1.24, halfTrackF: 0.79, halfTrackR: 0.78,
      hardPointY: -0.03, radiusF: 0.316, radiusR: 0.33, restLength: 0.33, maxTravel: 0.18,
      stiffness: 40, compression: 5.0, relaxation: 5.6, antiRoll: 3450
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 6, gearboxType: '6-Speed Sequential',
      ratios: [3.28, 2.29, 1.73, 1.36, 1.11, 0.92], reverseRatio: -2.90, finalDrive: 3.45,
      shiftTime: 0.065, efficiency: 0.92, lsdLockPower: 0.55, lsdLockCoast: 0.45,
      idleRpm: 1250, redlineRpm: 7200,
      torqueCurve: [[1200, 410], [2800, 620], [4500, 650], [5800, 640], [6800, 585], [7200, 515]]
    },
    tyres: {
      muPeak: 1.42, latGrip: 1.84, slipPeakDeg: 11.5, slidePlateau: 0.82,
      brakeTorque: 13600, brakeBiasFront: 0.62, aeroCdA: 0.90, downforceClA: 1.48,
      maxSteerRad: 0.40, highSpeedSteerScale: 0.40, driftBias: 0.42
    },
    ratings: { speed: 84, accel: 91, cornering: 98, drift: 42, launch: 87, braking: 97 }
  },

  bmw: {
    id: 'bmw',
    name: 'BMW M3 GT2',
    shortName: 'BMW M3 GT2',
    tag: '4.0L NA V8 (Var.) · RWD · 6-Seq',
    variantNote: 'E92 GT2 endurance racer (high-revving 8,400 RPM NA V8; output varies by series)',
    topSpeedKmh: 280,
    mass: 1245,
    comOffset: [0, -0.17, 0.04],
    inertia: [2120, 2340, 490],
    glb: {
      url: '/assets/racing/cars/bmw_m3_gt2.glb',
      targetLength: 4.65, rotY: 0,
      halfExtents: [0.95, 0.29, 2.24], chassisColliderYOffset: -0.06,
      frontZ: 1.44, rearZ: -1.28, halfTrackF: 0.82, halfTrackR: 0.82,
      hardPointY: -0.03, radiusF: 0.331, radiusR: 0.331, restLength: 0.33, maxTravel: 0.19,
      stiffness: 39, compression: 4.9, relaxation: 5.5, antiRoll: 3000
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 6, gearboxType: '6-Speed Sequential',
      ratios: [3.20, 2.24, 1.70, 1.35, 1.11, 0.94], reverseRatio: -2.90, finalDrive: 3.68,
      shiftTime: 0.08, efficiency: 0.91, lsdLockPower: 0.62, lsdLockCoast: 0.42,
      idleRpm: 1250, redlineRpm: 8500,
      torqueCurve: [[1300, 320], [3600, 445], [5800, 505], [7200, 495], [8100, 465], [8500, 420]]
    },
    tyres: {
      muPeak: 1.32, latGrip: 1.64, slipPeakDeg: 11.0, slidePlateau: 0.83,
      brakeTorque: 11800, brakeBiasFront: 0.60, aeroCdA: 0.84, downforceClA: 1.15,
      maxSteerRad: 0.42, highSpeedSteerScale: 0.42, driftBias: 0.58
    },
    ratings: { speed: 82, accel: 82, cornering: 90, drift: 58, launch: 80, braking: 89 }
  },

  supra: {
    id: 'supra',
    name: 'Toyota Supra Tamon',
    shortName: 'Toyota Supra Tamon',
    tag: '3.0L 2JZ-GTE · RWD · 6-Manual',
    variantNote: 'A80 Supra RZ with Tamon Design bodywork & responsive 2JZ-GTE drift tune',
    topSpeedKmh: 270,
    mass: 1480,
    comOffset: [0, -0.17, 0.14], // front-engine 53/47 great for kicking tail out smoothly
    inertia: [2240, 2420, 580],
    glb: {
      url: '/assets/racing/cars/toyota_supra_tamon.glb',
      targetLength: 4.52, rotY: 0,
      halfExtents: [0.95, 0.28, 2.18], chassisColliderYOffset: -0.06,
      frontZ: 1.31, rearZ: -1.24, halfTrackF: 0.84, halfTrackR: 0.82,
      hardPointY: -0.03, radiusF: 0.33, radiusR: 0.33, restLength: 0.34, maxTravel: 0.21,
      stiffness: 35, compression: 4.5, relaxation: 5.1, antiRoll: 2350
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 6, gearboxType: '6-Speed Manual',
      ratios: [3.35, 2.18, 1.56, 1.21, 1.00, 0.82], reverseRatio: -3.10, finalDrive: 3.45,
      shiftTime: 0.22, efficiency: 0.90, lsdLockPower: 0.88, lsdLockCoast: 0.60, // 2-way drift LSD!
      idleRpm: 900, redlineRpm: 7200,
      torqueCurve: [[1000, 290], [2600, 460], [4200, 560], [5600, 540], [6600, 490], [7200, 430]]
    },
    tyres: {
      muPeak: 1.24, latGrip: 1.54, slipPeakDeg: 13.0, slidePlateau: 0.88, // planted on normal turns; smooth sustained slides on flick!
      brakeTorque: 10600, brakeBiasFront: 0.63, aeroCdA: 0.78, downforceClA: 0.45,
      maxSteerRad: 0.46, highSpeedSteerScale: 0.39, driftBias: 0.98
    },
    ratings: { speed: 78, accel: 73, cornering: 83, drift: 98, launch: 75, braking: 80 }
  },

  skyline: {
    id: 'skyline',
    name: 'Nissan Skyline R34 GT-R',
    shortName: 'Nissan Skyline R34',
    tag: '2.6L RB26DETT · ATTESA AWD · 6-Man',
    variantNote: 'R34 GT-R (280 PS rating / strong midrange AWD traction & corner-exit stability)',
    topSpeedKmh: 260,
    mass: 1560,
    comOffset: [0, -0.17, 0.16],
    inertia: [2420, 2600, 610],
    glb: {
      url: '/assets/racing/cars/nissan_skyline_r34.glb',
      targetLength: 4.60, rotY: 0,
      halfExtents: [0.91, 0.28, 2.22], chassisColliderYOffset: -0.06,
      frontZ: 1.42, rearZ: -1.28, halfTrackF: 0.75, halfTrackR: 0.76,
      hardPointY: -0.03, radiusF: 0.325, radiusR: 0.325, restLength: 0.35, maxTravel: 0.22,
      stiffness: 35, compression: 4.5, relaxation: 5.1, antiRoll: 2450
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.25, gearCount: 6, gearboxType: '6-Speed Manual',
      ratios: [3.62, 2.38, 1.72, 1.32, 1.04, 0.85], reverseRatio: -3.20, finalDrive: 3.54,
      shiftTime: 0.22, efficiency: 0.90, lsdLockPower: 0.72, lsdLockCoast: 0.45,
      idleRpm: 900, redlineRpm: 8000,
      torqueCurve: [[1000, 285], [3000, 445], [4600, 515], [6400, 495], [7500, 455], [8000, 405]]
    },
    tyres: {
      muPeak: 1.28, latGrip: 1.62, slipPeakDeg: 11.5, slidePlateau: 0.86,
      brakeTorque: 11200, brakeBiasFront: 0.60, aeroCdA: 0.76, downforceClA: 0.48,
      maxSteerRad: 0.44, highSpeedSteerScale: 0.41, driftBias: 0.68
    },
    ratings: { speed: 75, accel: 78, cornering: 92, drift: 68, launch: 100, braking: 86 }
  },

  challenger: {
    id: 'challenger',
    name: 'Dodge Challenger Hellcat',
    shortName: 'Dodge Challenger',
    tag: '6.2L Supercharged V8 · RWD · 8-Auto',
    variantNote: 'SRT Hellcat baseline (717 hp, 881 Nm brute low-end torque & heavy muscle slides)',
    topSpeedKmh: 315,
    mass: 1990,
    comOffset: [0, -0.16, 0.18], // heavy front V8 55/45
    inertia: [3250, 3550, 780],
    glb: {
      url: '/assets/racing/cars/dodge_challenger.glb',
      targetLength: 4.95, rotY: -Math.PI / 2,
      halfExtents: [1.02, 0.30, 2.38], chassisColliderYOffset: -0.05,
      frontZ: 1.51, rearZ: -1.36, halfTrackF: 0.84, halfTrackR: 0.90,
      hardPointY: -0.03, radiusF: 0.35, radiusR: 0.36, restLength: 0.36, maxTravel: 0.22,
      stiffness: 34, compression: 4.3, relaxation: 5.0, antiRoll: 2100
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 8, gearboxType: '8-Speed Automatic',
      ratios: [4.25, 2.86, 2.02, 1.52, 1.18, 0.94, 0.78, 0.66], reverseRatio: -3.30, finalDrive: 2.92,
      shiftTime: 0.13, efficiency: 0.89, lsdLockPower: 0.80, lsdLockCoast: 0.45,
      idleRpm: 800, redlineRpm: 6500,
      torqueCurve: [[900, 610], [2200, 810], [4000, 881], [5400, 830], [6100, 760], [6500, 680]]
    },
    tyres: {
      muPeak: 1.22, latGrip: 1.50, slipPeakDeg: 12.5, slidePlateau: 0.87, // grippy on normal bends; effortless power slides under throttle/handbrake!
      brakeTorque: 10800, brakeBiasFront: 0.62, aeroCdA: 0.86, downforceClA: 0.22,
      maxSteerRad: 0.43, highSpeedSteerScale: 0.34, driftBias: 0.97
    },
    ratings: { speed: 89, accel: 91, cornering: 68, drift: 97, launch: 80, braking: 75 }
  },

  nano: {
    id: 'nano',
    name: 'Tata Nano',
    shortName: 'Tata Nano',
    tag: '624cc Twin-Cyl · Rear-RWD · 4-Manual',
    variantNote: '624cc petrol rear-engine RWD (38 PS, 51 Nm; tight-course footprint & agility)',
    topSpeedKmh: 105,
    mass: 635,
    comOffset: [0, -0.14, -0.06], // nimble microcar weight balance
    inertia: [820, 940, 280],
    glb: {
      url: '/assets/racing/cars/tata_nano.glb',
      targetLength: 3.10, rotY: -Math.PI / 2,
      halfExtents: [0.82, 0.36, 1.46], chassisColliderYOffset: -0.02,
      frontZ: 1.02, rearZ: -0.98, halfTrackF: 0.68, halfTrackR: 0.66,
      hardPointY: -0.02, radiusF: 0.27, radiusR: 0.27, restLength: 0.30, maxTravel: 0.18,
      stiffness: 34, compression: 4.2, relaxation: 4.8, antiRoll: 1200
    },
    drivetrain: {
      layout: 'RWD', frontBias: 0.0, gearCount: 4, gearboxType: '4-Speed Manual',
      ratios: [3.41, 1.95, 1.28, 0.90], reverseRatio: -3.40, finalDrive: 3.92,
      shiftTime: 0.28, efficiency: 0.88, lsdLockPower: 0.15, lsdLockCoast: 0.10, // open diff!
      idleRpm: 1000, redlineRpm: 5800,
      torqueCurve: [[1000, 32], [2200, 46], [3500, 52], [4800, 49], [5400, 44], [5800, 36]]
    },
    tyres: {
      muPeak: 1.12, latGrip: 1.52, slipPeakDeg: 11.5, slidePlateau: 0.82,
      brakeTorque: 3600, brakeBiasFront: 0.58, aeroCdA: 0.78, downforceClA: 0.05,
      maxSteerRad: 0.54, highSpeedSteerScale: 0.58, driftBias: 0.30
    },
    ratings: { speed: 24, accel: 20, cornering: 76, drift: 30, launch: 25, braking: 55 }
  },

  cybertruck: {
    id: 'cybertruck',
    name: 'Tesla Cybertruck',
    shortName: 'Cybertruck',
    tag: 'Tri-Motor EV · AWD · 1-Speed Direct',
    variantNote: 'Cyberbeast tri-motor electric AWD (845 hp instant torque, 3,104 kg, low battery CoM, 209 km/h)',
    topSpeedKmh: 209,
    mass: 3104,
    comOffset: [0, -0.30, 0.02], // low floor-mounted battery pack keeps heavy truck planted
    inertia: [5200, 6100, 1850],
    glb: {
      url: '/assets/racing/cars/cybertruck.glb',
      targetLength: 5.68, rotY: Math.PI / 2,
      halfExtents: [1.08, 0.56, 2.74], chassisColliderYOffset: -0.02,
      frontZ: 1.90, rearZ: -1.85, halfTrackF: 0.94, halfTrackR: 0.94,
      hardPointY: 0.08, radiusF: 0.44, radiusR: 0.44, restLength: 0.42, maxTravel: 0.28,
      stiffness: 42, compression: 5.2, relaxation: 5.8, antiRoll: 2400
    },
    drivetrain: {
      layout: 'AWD', frontBias: 0.42, gearCount: 1, gearboxType: '1-Speed EV',
      ratios: [1.00], reverseRatio: -1.00, finalDrive: 9.73,
      shiftTime: 0.0, efficiency: 0.95, lsdLockPower: 0.55, lsdLockCoast: 0.35,
      idleRpm: 0, redlineRpm: 18000,
      // Flat instant EV torque curve from 0 RPM, tapering softly near top speed
      torqueCurve: [[0, 1180], [2000, 1180], [6000, 1140], [10000, 960], [14000, 720], [18000, 480]]
    },
    tyres: {
      muPeak: 1.32, latGrip: 1.62, slipPeakDeg: 10.5, slidePlateau: 0.80,
      brakeTorque: 12800, brakeBiasFront: 0.62, aeroCdA: 0.92, downforceClA: 0.14,
      maxSteerRad: 0.52, highSpeedSteerScale: 0.54, driftBias: 0.26
    },
    ratings: { speed: 62, accel: 94, cornering: 74, drift: 58, launch: 98, braking: 82 }
  }
};
