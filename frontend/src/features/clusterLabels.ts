export const CLUSTER_LABELS_MAP_VERSION = 'v3';

export interface ClusterLabel {
  name: string;
  /** Shown under the name in the legend. */
  description: string;
}

const CLUSTER_LABELS: Record<number, ClusterLabel> = {
  0: { name: 'Grand Strategy & Management', description: 'Civilization, Hearts of Iron, RimWorld, tower defense' },
  1: { name: 'Arcade Brawlers & Quick Action', description: 'Short, score-driven action and fighting games' },
  2: { name: 'Story-Driven & Visual Novels', description: 'Choice-based narrative games' },
  3: { name: 'Open-World & Action RPGs', description: 'Elden Ring, The Witcher 3, Terraria' },
  4: { name: 'Survival & Horror', description: 'Phasmophobia, Subnautica, Dying Light' },
  5: { name: 'Multiplayer Shooters', description: 'Counter-Strike, battle royale, co-op shooters' },
  6: { name: 'Sandbox & Simulation', description: 'Stardew Valley, driving sims, city builders' },
  7: { name: 'Platformers & Action Roguelikes', description: 'Hollow Knight, Celeste, Dead Cells' },
  8: { name: 'Quirky Adventure & Exploration', description: 'Short, offbeat and point-and-click adventures' },
  9: { name: 'Idle, Puzzle & Cozy', description: 'Cookie Clicker, GRIS, Unpacking' },
  10: { name: 'Third-Person Action Adventure', description: 'Cinematic and licensed action adventures' },
  11: { name: 'Casual & Party (mixed)', description: 'Low-confidence: a mixed group of small casual games' },
};

/** The descriptive label for a cluster, or null when none applies to this map version. */
export function clusterLabel(mapVersion: string | undefined, clusterId: number): ClusterLabel | null {
  if (mapVersion !== CLUSTER_LABELS_MAP_VERSION) return null;
  return CLUSTER_LABELS[clusterId] ?? null;
}

/* Adjust other files to utilize the cluster_labels function */