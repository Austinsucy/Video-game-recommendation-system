/** The map version these names were written for. Cluster ids change when the map is rebuilt. */
export const CLUSTER_LABELS_MAP_VERSION = 'v3';

// Descriptive names for map v3's 12 K-Means clusters, from each cluster's
// most reviewed games and genre mix. They summarize common features and are
// not official genres.
const CLUSTER_NAMES: Record<number, string> = {
  0: 'Strategy & Management',
  1: 'Arcade Brawlers & Quick Action',
  2: 'Story-Driven & Visual Novels',
  3: 'RPGs & Open Worlds',
  4: 'Survival & Horror',
  5: 'Shooters & Multiplayer Action',
  6: 'Sandbox & Simulation',
  7: 'Platformers & Action Roguelikes',
  8: 'Adventure & Exploration',
  9: 'Casual, Puzzle & Idle',
  10: 'Third-Person Action Adventure',
  11: 'Casual & Miscellaneous',
};

const NAMES_BY_ID: ReadonlyMap<number, string> = new Map(
  Object.entries(CLUSTER_NAMES).map(([id, name]) => [Number(id), name]),
);

/** Every cluster's descriptive name for this map version, or null when none are written for it. */
export function clusterNamesFor(mapVersion: string | undefined): ReadonlyMap<number, string> | null {
  return mapVersion === CLUSTER_LABELS_MAP_VERSION ? NAMES_BY_ID : null;
}

/**
 * A cluster's descriptive name on the map version it was written for, or
 * `fallback` (the name stored in the map database, e.g. "Cluster 7") on any
 * other version.
 */
export function clusterName(mapVersion: string | undefined, clusterId: number, fallback: string): string {
  if (mapVersion !== CLUSTER_LABELS_MAP_VERSION) return fallback;
  return CLUSTER_NAMES[clusterId] ?? fallback;
}
