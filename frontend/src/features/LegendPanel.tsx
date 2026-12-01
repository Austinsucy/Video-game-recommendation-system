import type { MapGame } from '../services/gameService';
import { clusterName } from './clusterLabels';
import FeaturePanel from './FeaturePanel';

interface LegendEntry { id: number; name: string; color: string; count: number; }

function clusterLegend(games: MapGame[], mapVersion: string): LegendEntry[] {
  const entries = new Map<number, LegendEntry>();
  for (const game of games) {
    const entry = entries.get(game.clusterId);
    if (entry) entry.count += 1;
    else {
      entries.set(game.clusterId, {
        id: game.clusterId,
        name: clusterName(mapVersion, game.clusterId, game.clusterName),
        color: game.clusterColor,
        count: 1,
      });
    }
  }
  return [...entries.values()].sort((a, b) => a.id - b.id);
}

interface LegendPanelProps {
  games: MapGame[];
  mapVersion: string;
  onClose: () => void;
}

export default function LegendPanel({ games, mapVersion, onClose }: LegendPanelProps) {
  const entries = clusterLegend(games, mapVersion);
  return (
    <FeaturePanel
      title="Legend"
      summary="Each color is a group of games with similar features. Cluster names summarize common features and are not official genres."
      onClose={onClose}
    >
      <ul className="legend-list">
        {entries.map((entry) => (
          <li key={entry.id}>
            <span className="cluster-swatch" style={{ backgroundColor: entry.color }} aria-hidden="true" />
            <span className="legend-name">{entry.name}</span>
            <span className="legend-count">{entry.count.toLocaleString()} games</span>
          </li>
        ))}
      </ul>
    </FeaturePanel>
  );
}
