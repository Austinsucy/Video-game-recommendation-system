import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import GameInfoPanel from './components/info/GameInfoPanel';
import GameMap, { type GameMapHandle, type Obscured } from './components/map/GameMap';
import MapControls from './components/map/MapControls';
import TopToolbar from './components/toolbar/TopToolbar';
import { clusterNamesFor } from './features/clusterLabels';
import FeaturePanelHost from './features/FeaturePanelHost';
import { featureButtonId, type FeatureId } from './features/features';
import { matchesGenre } from './features/genreFilter';
import { LEAVE_LABEL, type LibraryView } from './features/libraryView';
import GuidedTour from './features/tour/GuidedTour';
import { TOUR_STEPS } from './features/tour/tourSteps';
import { hasSeenTour, markTourSeen } from './features/tour/tourStorage';
import { useScan } from './features/useScan';
import { useSteamLibrary } from './features/useSteamLibrary';
import { loadShowRegionNames, saveShowRegionNames } from './features/regionNamesStorage';
import { getGameDetails, getMap } from './services/gameService';
import type { GameDetails, GameSummary, MapData, MapGame } from './services/gameService';
import type { ThemeMode } from './theme';
import './app.css';

// Width a floating panel covers: its CSS width variable plus a gap on each
// side (app.css). Read from CSS so the narrow-window widths apply too. The map
// centres games in the strip between the panels.
function panelSpace(widthVariable: '--info-width' | '--feature-width') {
  const style = getComputedStyle(document.documentElement);
  return parseFloat(style.getPropertyValue(widthVariable)) + 2 * parseFloat(style.getPropertyValue('--gap'));
}

interface AppProps {
  themeMode: ThemeMode;
  onToggleThemeMode: () => void;
}

export default function App({ themeMode, onToggleThemeMode }: AppProps) {
  const [map, setMap] = useState<MapData | null>(null);
  const [mapError, setMapError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [details, setDetails] = useState<GameDetails | null>(null);
  const [detailsError, setDetailsError] = useState<{ id: number; message: string } | null>(null);
  const [activeFeature, setActiveFeature] = useState<FeatureId | null>(null);
  const [selectedGenre, setSelectedGenre] = useState('');
  const [switching, setSwitching] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [showRegionNames, setShowRegionNames] = useState(loadShowRegionNames);
  const mapRef = useRef<GameMapHandle>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  const steam = useSteamLibrary(map);
  const libraryView: LibraryView = switching ? 'switching' : steam.scene;
  const games = useMemo(() => {
    if (steam.scene !== 'library' || steam.overlay?.kind !== 'laidOut') return map?.games ?? null;
    const byId = new Map((map?.games ?? []).map((game) => [game.id, game]));
    return [...steam.overlay.positions.keys()].flatMap((id) => byId.get(id) ?? []);
  }, [map, steam.scene, steam.overlay]);
  const gameById = useMemo(() => new Map((games ?? []).map((game) => [game.id, game])), [games]);
  if (selectedId !== null && games && !gameById.has(selectedId)) setSelectedId(null);
  const selectedGame = selectedId === null ? null : gameById.get(selectedId) ?? null;
  const selectedGameId = selectedGame?.id ?? null;
  const infoPanelOpen = selectedGame !== null;
  const featurePanelOpen = activeFeature !== null;
  const genres = useMemo(
    () => [...new Set((games ?? []).flatMap((game) => game.genres))].sort(),
    [games],
  );
  // The genre filter returns on its own when the full map comes back.
  const activeGenre = genres.includes(selectedGenre) ? selectedGenre : '';

  // GM 2: load the map once; a failed load shows no nodes and a retry button (REL 3).
  // GW 1: on a first visit the guided tour starts once the map has loaded, so
  // every step has something to point at.
  useEffect(() => {
    let ignore = false;
    getMap()
      .then((data) => {
        if (ignore) return;
        setMap(data);
        if (!hasSeenTour()) setTourOpen(true);
      })
      .catch(() => {
        if (!ignore) setMapError('The game map could not be loaded. Check your connection, then try again.');
      });
    return () => { ignore = true; };
  }, [loadAttempt]);

  // GIP 1: the title shows at once; the rest fills in when the details arrive.
  // A late response for a previously selected game is ignored.
  useEffect(() => {
    if (selectedGameId === null) return;
    let ignore = false;
    getGameDetails(selectedGameId)
      .then((data) => {
        if (!ignore) {
          setDetails(data);
          setDetailsError(null);
        }
      })
      .catch(() => {
        if (!ignore) {
          setDetailsError({
            id: selectedGameId,
            message: 'This game\'s information could not be loaded. Close this panel and select the game again to retry.',
          });
        }
      });
    return () => { ignore = true; };
  }, [selectedGameId]);

  // Move focus into the panel when it opens, not every time the game changes.
  useEffect(() => {
    if (infoPanelOpen) closeButton.current?.focus();
  }, [infoPanelOpen]);

  // Every way of choosing a game (node click, search, similar games, scan)
  // goes through here. A node click leaves the viewport alone.
  const selectGame = useCallback((game: MapGame) => {
    setSelectedId(game.id);
  }, []);

  // Selecting a game always opens the info panel, so leave room for it even
  // before it has rendered.
  function obscuredAfterSelect(): Obscured {
    return {
      left: featurePanelOpen ? panelSpace('--feature-width') : 0,
      right: panelSpace('--info-width'),
    };
  }

  function selectAndLocate(game: MapGame) {
    selectGame(game);
    mapRef.current?.focusGame(game.id, obscuredAfterSelect());
  }

  // SC 1: scan picks go through selectAndLocate. Choosing a game yourself,
  // closing the info panel or closing the Scan panel stops the scan.
  const scan = useScan(games, activeGenre, selectAndLocate);

  function chooseGame(game: MapGame) {
    scan.stop();
    selectGame(game);
  }

  function chooseAndLocate(game: MapGame) {
    scan.stop();
    selectAndLocate(game);
  }

  function selectSimilar(summary: GameSummary) {
    const game = gameById.get(summary.id);
    if (game) chooseAndLocate(game);
  }

  function closeInfoPanel() {
    scan.stop();
    setSelectedId(null);
    setDetails(null);
    setDetailsError(null);
    mapRef.current?.focus();
  }

  function leaveLibraryView() {
    if (libraryView === 'switching') mapRef.current?.skipTransition();
    else steam.hide();
    mapRef.current?.focus();
  }

  function clearLibrary() {
    steam.clear();
    mapRef.current?.focus();
  }

  function toggleFeature(id: FeatureId) {
    if (activeFeature === 'scan') scan.stop();
    setActiveFeature((current) => (current === id ? null : id));
  }

  function closeFeature() {
    if (activeFeature === 'scan') scan.stop();
    if (activeFeature) document.getElementById(featureButtonId(activeFeature))?.focus();
    setActiveFeature(null);
  }

  function startTour() {
    scan.stop();
    // Close the open panel so it does not cover the map, and park focus on the
    // Help button; the tour returns focus there when it ends.
    if (activeFeature) document.getElementById(featureButtonId(activeFeature))?.focus();
    setActiveFeature(null);
    setTourOpen(true);
  }

  function closeTour() {
    markTourSeen();
    setTourOpen(false);
  }

  function retryMap() {
    setMapError('');
    setLoadAttempt((attempt) => attempt + 1);
  }

  const matchingCount = useMemo(
    () => games?.filter((game) => matchesGenre(game, activeGenre)).length ?? 0,
    [games, activeGenre],
  );
  const visibleDetails = useMemo(() => {
    if (selectedGameId === null || details?.id !== selectedGameId) return null;
    return { ...details, similarGames: details.similarGames.filter((game) => gameById.has(game.id)) };
  }, [details, selectedGameId, gameById]);
  const visibleError = selectedGameId !== null && detailsError?.id === selectedGameId ? detailsError.message : '';

  return (
    <div className={`app-shell${infoPanelOpen ? ' has-info-panel' : ''}`}>
      <TopToolbar
        games={games}
        activeFeature={activeFeature}
        onToggleFeature={toggleFeature}
        onSearchSelect={chooseAndLocate}
        themeMode={themeMode}
        onToggleThemeMode={onToggleThemeMode}
      />

      <main
        className="map-area"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && infoPanelOpen) closeInfoPanel();
        }}
      >
        {map && map.games.length > 0 && (
          <GameMap
            ref={mapRef}
            games={map.games}
            library={steam.overlay}
            scene={steam.scene}
            highlightLibrary={steam.highlight}
            onTransitionChange={setSwitching}
            selectedId={selectedGameId}
            similarGames={visibleDetails?.similarGames}
            obscuredLeft={featurePanelOpen ? panelSpace('--feature-width') : 0}
            obscuredRight={infoPanelOpen ? panelSpace('--info-width') : 0}
            selectedGenre={activeGenre}
            clusterNames={showRegionNames ? clusterNamesFor(map.version) : null}
            onSelectGame={chooseGame}
            onClickBackground={closeInfoPanel}
            themeMode={themeMode}
          />
        )}

        {!map && !mapError && (
          <div className="map-message" role="status">
            <CircularProgress size={18} thickness={5} aria-hidden="true" />
            Loading map…
          </div>
        )}
        {mapError && (
          <div className="map-message map-error" role="alert">
            <p>{mapError}</p>
            <Button variant="outlined" size="small" onClick={retryMap}>Try again</Button>
          </div>
        )}
        {games?.length === 0 && (
          <div className="map-message" role="status">This map version has no games to show.</div>
        )}

        {map && games && games.length > 0 && (
          <>
            {/* Not shown on screen; it describes the map to screen readers and announces filter counts. */}
            <p id="map-instructions" className="visually-hidden" aria-live="polite">
              {steam.scene === 'library' && 'My library · '}
              {activeGenre
                ? `${matchingCount.toLocaleString()} of ${games.length.toLocaleString()} games · ${activeGenre}`
                : `${games.length.toLocaleString()} games`}
              {' · '}map {map.version}
              {' · '}Drag to pan, scroll to zoom, click a dot for details
            </p>
            {libraryView !== 'full' && (
              <Button
                variant="contained"
                size="small"
                disableElevation
                className="library-back"
                onClick={leaveLibraryView}
              >
                {LEAVE_LABEL[libraryView]}
              </Button>
            )}
            <MapControls
              onZoomIn={() => mapRef.current?.zoomIn()}
              onZoomOut={() => mapRef.current?.zoomOut()}
              onReset={() => mapRef.current?.resetView()}
              regionNames={clusterNamesFor(map.version) ? {
                on: showRegionNames,
                onToggle: () => {
                  saveShowRegionNames(!showRegionNames);
                  setShowRegionNames(!showRegionNames);
                },
              } : null}
            />
          </>
        )}

        {activeFeature && (
          <FeaturePanelHost
            feature={activeFeature}
            games={games ?? []}
            mapVersion={map?.version ?? ''}
            genres={genres}
            selectedGenre={activeGenre}
            onGenreChange={setSelectedGenre}
            scan={scan}
            steam={steam}
            mapFailed={mapError !== ''}
            libraryView={libraryView}
            onLeaveLibraryView={leaveLibraryView}
            onClearLibrary={clearLibrary}
            onClose={closeFeature}
            onStartTour={startTour}
          />
        )}

        {selectedGame && (
          <GameInfoPanel
            game={selectedGame}
            mapVersion={map?.version ?? ''}
            details={visibleDetails}
            error={visibleError}
            onClose={closeInfoPanel}
            onSelectSimilar={selectSimilar}
            closeButtonRef={closeButton}
          />
        )}
      </main>

      {tourOpen && <GuidedTour steps={TOUR_STEPS} onClose={closeTour} />}
    </div>
  );
}
