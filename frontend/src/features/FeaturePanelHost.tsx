import type { MapGame } from '../services/gameService';
import type { FeatureId } from './features';
import type { LibraryView } from './libraryView';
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
  /** The published map's version; cluster names are written for one version. */
  mapVersion: string;
  /** Every genre on the map on screen, sorted. */
  genres: string[];
  scan: ScanState;
  steam: SteamLibraryState;
  mapFailed: boolean;
  libraryView: LibraryView;
  onLeaveLibraryView: () => void;
  onClearLibrary: () => void;
  onClose: () => void;
  selectedGenre: string;
  onGenreChange: (genre: string) => void;
  onStartTour: () => void;
}

/** Renders the panel for the toolbar feature that is open. */
export default function FeaturePanelHost({
  feature,
  games,
  mapVersion,
  genres,
  scan,
  steam,
  mapFailed,
  libraryView,
  onLeaveLibraryView,
  onClearLibrary,
  onClose,
  selectedGenre,
  onGenreChange,
  onStartTour,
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
      return <LegendPanel games={games} mapVersion={mapVersion} onClose={onClose} />;

    case 'scan':
      return <ScanPanel scan={scan} onClose={onClose} />;

    case 'share':
      return <SaveSharePanel onClose={onClose} />;

    case 'steam':
      return (
        <SteamLibraryPanel
          steam={steam}
          mapFailed={mapFailed}
          libraryView={libraryView}
          onLeaveLibraryView={onLeaveLibraryView}
          onClear={onClearLibrary}
          onClose={onClose}
        />
      );

    case 'help':
      return <HelpPanel onClose={onClose} onStartTour={onStartTour} />;
  }
}