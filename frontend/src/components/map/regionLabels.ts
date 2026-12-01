import type { MapGame } from '../../services/gameService';

/** Where a cluster's name sits on the full map, in map coordinates. */
export interface RegionAnchor {
  clusterId: number;
  name: string;
  /** The cluster's #rrggbb color on the map. */
  color: string;
  x: number;
  y: number;
}

const GRID = 48; // cells per side when looking for a cluster's heartland

/**
 * A cluster color made readable as text on the map background: mixed toward
 * white on a dark map and toward black on a light one, so the yellow and grey
 * clusters stay legible in both themes while keeping their hue.
 */
export function regionTextColor(clusterHex: string, darkBackground: boolean): string {
  const value = parseInt(clusterHex.slice(1), 16);
  const target = darkBackground ? 255 : 0;
  const amount = darkBackground ? 0.5 : 0.45;
  const mix = (channel: number) => Math.round(channel + (target - channel) * amount);
  return `rgb(${mix((value >> 16) & 255)} ${mix((value >> 8) & 255)} ${mix(value & 255)})`;
}

/** True when a #rrggbb color is dark (relative luminance under 0.5). */
export function isDark(hex: string): boolean {
  const value = parseInt(hex.slice(1), 16);
  const lum = 0.2126 * ((value >> 16) & 255) + 0.7152 * ((value >> 8) & 255) + 0.0722 * (value & 255);
  return lum < 128;
}

/**
 * One spot per named cluster for its region label: the middle of the patch
 * of the map where that cluster is both dense and dominant.
 *
 * A cluster's plain average can land in another cluster's area (clusters come
 * from K-Means on the full vectors, not from the 2D layout, so some are split
 * or curved). Instead the map is cut into a grid, each cell scores
 * count x share for every cluster over its 3 x 3 neighbourhood, and the label
 * goes at the average of the cluster's games around its best cell.
 * Deterministic: ties go to the lower cell index.
 */
export function regionAnchors(games: MapGame[], names: ReadonlyMap<number, string>): RegionAnchor[] {
  if (games.length === 0 || names.size === 0) return [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const g of games) {
    minX = Math.min(minX, g.x); maxX = Math.max(maxX, g.x);
    minY = Math.min(minY, g.y); maxY = Math.max(maxY, g.y);
  }
  const cellW = Math.max(maxX - minX, 1e-6) / GRID;
  const cellH = Math.max(maxY - minY, 1e-6) / GRID;
  const cellOf = (g: MapGame) => {
    const cx = Math.min(GRID - 1, Math.floor((g.x - minX) / cellW));
    const cy = Math.min(GRID - 1, Math.floor((g.y - minY) / cellH));
    return cy * GRID + cx;
  };

  const clusterIds = [...names.keys()];
  const slot = new Map(clusterIds.map((id, i) => [id, i]));
  const counts = clusterIds.map(() => new Float64Array(GRID * GRID));
  const totals = new Float64Array(GRID * GRID);
  for (const g of games) {
    const cell = cellOf(g);
    totals[cell] += 1;
    const i = slot.get(g.clusterId);
    if (i !== undefined) counts[i][cell] += 1;
  }

  const neighbourhood = (grid: Float64Array, cell: number) => {
    const cx = cell % GRID, cy = Math.floor(cell / GRID);
    let sum = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x >= 0 && y >= 0 && x < GRID && y < GRID) sum += grid[y * GRID + x];
      }
    }
    return sum;
  };

  const anchors: RegionAnchor[] = [];
  clusterIds.forEach((clusterId, i) => {
    let best = -1, bestScore = 0;
    for (let cell = 0; cell < GRID * GRID; cell++) {
      if (counts[i][cell] === 0) continue;
      const own = neighbourhood(counts[i], cell);
      const score = own * (own / neighbourhood(totals, cell));
      if (score > bestScore) { bestScore = score; best = cell; }
    }
    if (best < 0) return;
    const bx = best % GRID, by = Math.floor(best / GRID);
    let sx = 0, sy = 0, n = 0, color = '';
    for (const g of games) {
      if (g.clusterId !== clusterId) continue;
      color ||= g.clusterColor;
      const cell = cellOf(g);
      if (Math.abs((cell % GRID) - bx) <= 1 && Math.abs(Math.floor(cell / GRID) - by) <= 1) {
        sx += g.x; sy += g.y; n++;
      }
    }
    anchors.push({ clusterId, name: names.get(clusterId)!, color, x: sx / n, y: sy / n });
  });
  return anchors;
}
