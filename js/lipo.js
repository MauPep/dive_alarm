/**
 * lipo.js - Client-Side 1S LiPo Discharge Curve & Percentage Calculator
 * NOTE: Evaluated purely client-side per FR-1.3 (no onboard percentage math)
 */

const LIPO_TABLE = [
  { mv: 4200, pct: 100 },
  { mv: 4120, pct: 90 },
  { mv: 4020, pct: 80 },
  { mv: 3920, pct: 70 },
  { mv: 3850, pct: 55 },
  { mv: 3780, pct: 40 },
  { mv: 3720, pct: 25 },
  { mv: 3650, pct: 15 },
  { mv: 3550, pct: 7 },
  { mv: 3450, pct: 2 },
  { mv: 3350, pct: 0 }
];

export function calculateBatteryPercentage(mv) {
  if (!mv || mv <= 0) return 0;
  if (mv >= LIPO_TABLE[0].mv) return 100;
  if (mv <= LIPO_TABLE[LIPO_TABLE.length - 1].mv) return 0;

  for (let i = 0; i < LIPO_TABLE.length - 1; i++) {
    const p1 = LIPO_TABLE[i];
    const p2 = LIPO_TABLE[i + 1];
    if (mv <= p1.mv && mv >= p2.mv) {
      const ratio = (mv - p2.mv) / (p1.mv - p2.mv);
      const pct = p2.pct + ratio * (p1.pct - p2.pct);
      return Math.round(pct);
    }
  }
  return 0;
}

export function getBatteryStatusColor(pct) {
  if (pct > 50) return '#22c55e'; // Green
  if (pct > 20) return '#f59e0b'; // Amber
  return '#ef4444'; // Red
}
