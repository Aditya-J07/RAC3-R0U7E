/**
 * Shared progression tracker for unlocking the Koenigsegg Jesko Carbon Fiber.
 * Unlock condition: beat the Try Hard AI bot on all 6 tracks.
 */

export const TRYHARD_UNLOCK_MAPS = [
  { id: 'paris', label: 'Paris' },
  { id: 'barcelona', label: 'Barcelona' },
  { id: 'tokyo', label: 'Tokyo' },
  { id: 'la', label: 'Los Angeles' },
  { id: 'tahiti', label: 'Tahiti Rally' },
  { id: 'alps', label: 'Alpine Peaks' }
];

const TRYHARD_MAP_IDS = TRYHARD_UNLOCK_MAPS.map((m) => m.id);
const LS_TRYHARD_WINS = 'rac3.tryhardWins';

export function getTryHardWins() {
  try {
    const raw = localStorage.getItem(LS_TRYHARD_WINS);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.filter((id) => TRYHARD_MAP_IDS.includes(id)))];
  } catch {
    return [];
  }
}

export function recordTryHardWin(mapId) {
  const prev = getTryHardWins();
  const wasUnlocked = prev.length >= TRYHARD_MAP_IDS.length;
  const next = TRYHARD_MAP_IDS.includes(mapId) && !prev.includes(mapId)
    ? [...prev, mapId]
    : prev;
  try {
    localStorage.setItem(LS_TRYHARD_WINS, JSON.stringify(next));
  } catch {}
  const allUnlocked = next.length >= TRYHARD_MAP_IDS.length;
  return {
    wins: next,
    count: next.length,
    total: TRYHARD_MAP_IDS.length,
    allUnlocked,
    unlockedNow: !wasUnlocked && allUnlocked
  };
}

export function getJeskoUnlockStatus() {
  const wins = getTryHardWins();
  const beatenSet = new Set(wins);
  return {
    unlocked: wins.length >= TRYHARD_MAP_IDS.length,
    beatenMaps: TRYHARD_UNLOCK_MAPS.filter((m) => beatenSet.has(m.id)),
    remainingMaps: TRYHARD_UNLOCK_MAPS.filter((m) => !beatenSet.has(m.id)),
    count: wins.length,
    total: TRYHARD_MAP_IDS.length,
    allMaps: TRYHARD_UNLOCK_MAPS.map((m) => ({ ...m, beaten: beatenSet.has(m.id) }))
  };
}

export function isCarUnlocked(carId) {
  if (carId !== 'jesko') return true;
  return getJeskoUnlockStatus().unlocked;
}
