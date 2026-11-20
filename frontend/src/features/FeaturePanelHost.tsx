import type { MapGame } from '../services/gameService';
import type { FeatureId } from './features';
import GenresPanel from './GenresPanel';
import HelpPanel from './HelpPanel';
import LegendPanel from './LegendPanel';
import RecommendationsPanel from './RecommendationsPanel';
import SaveSharePanel from './SaveSharePanel';
import ScanPanel from './ScanPanel';
import SteamLibraryPanel from './SteamLibraryPanel';
import type { ScanState } from './useScan';
import type { SteamLibraryState } from './useSteamLibrary';

interface FeaturePanelHostProps {
  feature: FeatureId;
  games: MapGame[];
  /** Every genre on the map on screen, sorted. */
  genres: string[];
  scan: ScanState;
  steam: SteamLibraryState;
  mapFailed: boolean;
  switching: boolean;
  onSkipTransition: () => void;
  onShowFullMap: () => void;
  onClearLibrary: () => void;
  onClose: () => void;
  selectedGenre: string;
  onGenreChange: (genre: string) => void;
}

/** Renders the panel for the toolbar feature that is open. */
export default function FeaturePanelHost({
  feature,
  games,
  genres,
  scan,
  steam,
  mapFailed,
  switching,
  onSkipTransition,
  onShowFullMap,
  onClearLibrary,
  onClose,
  selectedGenre,
  onGenreChange,
}: FeaturePanelHostProps) {
  switch (feature) {
    case 'recommendations':
      return <RecommendationsPanel onClose={onClose} />;

    case 'genres':
      return (
        <GenresPanel
          genres={genres}
          selectedGenre={selectedGenre}
          onGenreChange={onGenreChange}
          onClose={onClose}
        />
      );

    case 'legend':
      return <LegendPanel games={games} onClose={onClose} />;

    case 'scan':
      return <ScanPanel scan={scan} onClose={onClose} />;

    case 'share':
      return <SaveSharePanel onClose={onClose} />;

    case 'steam':
      return (
        <SteamLibraryPanel
          steam={steam}
          mapFailed={mapFailed}
          switching={switching}
          onSkipTransition={onSkipTransition}
          onShowFullMap={onShowFullMap}
          onClear={onClearLibrary}
          onClose={onClose}
        />
      );

    case 'help':
      return <HelpPanel onClose={onClose} />;
  }
}