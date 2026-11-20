import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LibraryOverlay, LibrarySpot } from '../components/map/dotModel';
import { logScores, popularityScores } from '../components/map/mapScale';
import type { MapData, MapGame } from '../services/gameService';
import {
  importSteamLibrary,
  layoutLibrary,
  libraryStore,
  LibraryRequestError,
  type LibraryCounts,
  type LibraryLayout,
  type SavedLibrary,
  type StoredLibrary,
} from '../services/steamLibraryService';

const STALE_MAP_MESSAGE = 'The map has been updated. Reload the page, then try again.';
const UNEXPECTED_MESSAGE = 'Something went wrong while loading your library. Try again.';

export interface SteamLibraryState {
  /** The saved library as the map draws it over the full map, or null with nothing saved. */
  overlay: LibraryOverlay | null;
  /** The library's games at their "My library" positions while that map is on screen, else null. */
  games: MapGame[] | null;
  /** Whether the full map picks out the library's games. */
  highlight: boolean;
  setHighlight(on: boolean): void;
  mapReady: boolean;
  counts: LibraryCounts | null;
  savedCount: number;
  busy: 'steam' | 'layout' | null;
  error: string;
  load(steamId: string): void;
  show(): void;
  hide(): void;
  clear(): void;
}

interface LaidOutLibrary {
  games: MapGame[];
  spots: Map<number, LibrarySpot>;
}

function layOutOnMap(
  map: MapData | null,
  library: SavedLibrary,
  layout: LibraryLayout | null,
): LaidOutLibrary | null {
  if (!map || !layout || layout.mapVersion !== map.version) return null;
  if (layout.positions.length === 0 || layout.positions.length !== library.games.length) return null;
  const byId = new Map(map.games.map((game) => [game.id, game]));
  const minutesById = new Map(library.games.map((game) => [game.gameId, game.minutes]));
  const games: MapGame[] = [];
  const minutes: number[] = [];
  for (const { gameId, x, y } of layout.positions) {
    const game = byId.get(gameId);
    const played = minutesById.get(gameId);
    if (!game || played === undefined) return null;
    games.push({ ...game, x, y });
    minutes.push(played);
  }
  const hasPlaytime = minutes.some((played) => played > 0);
  const sizes = hasPlaytime ? logScores(minutes) : popularityScores(games);
  const spots = new Map(games.map((game, i) => [game.id, { x: game.x, y: game.y, size: sizes[i] }]));
  return spots.size === games.length ? { games, spots } : null;
}

/** SI 1: the Steam library and its "My library" map, kept apart from the full map. */
export function useSteamLibrary(map: MapData | null): SteamLibraryState {
  const [stored, setStored] = useState<StoredLibrary | null>(() => libraryStore.read());
  const [showing, setShowing] = useState(false);
  const [highlight, setHighlight] = useState(false);
  const [busy, setBusy] = useState<SteamLibraryState['busy']>(null);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const mapRef = useRef(map);

  useEffect(() => {
    mapRef.current = map;
  }, [map]);

  const laidOut = useMemo(
    () => (stored ? layOutOnMap(map, stored.library, stored.layout) : null),
    [map, stored],
  );
  const overlay = useMemo<LibraryOverlay | null>(() => {
    if (!map || !stored) return null;
    if (laidOut) return { kind: 'laidOut', spots: laidOut.spots };
    return { kind: 'members', ids: new Set(stored.library.games.map((game) => game.gameId)) };
  }, [map, stored, laidOut]);

  /** Starts a request and returns a check that turns false once something newer began. */
  const begin = useCallback((kind: 'steam' | 'layout') => {
    const id = ++latest.current;
    setBusy(kind);
    setError('');
    return () => id === latest.current;
  }, []);

  const save = useCallback((next: StoredLibrary) => {
    libraryStore.write(next);
    setStored(next);
  }, []);

  const finish = useCallback((next: StoredLibrary) => {
    save(next);
    setShowing(true);
    setBusy(null);
  }, [save]);

  const fail = useCallback((caught: unknown) => {
    setError(caught instanceof LibraryRequestError ? caught.message : UNEXPECTED_MESSAGE);
    setBusy(null);
  }, []);

  const layOut = useCallback(
    async (library: SavedLibrary) => {
      const layout = await layoutLibrary(library.games.map((game) => game.gameId));
      if (!layOutOnMap(mapRef.current, library, layout)) throw new LibraryRequestError(STALE_MAP_MESSAGE);
      return layout;
    },
    [],
  );

  const load = useCallback(
    (steamId: string) => {
      if (!mapRef.current) return;
      const current = begin('steam');
      (async () => {
        try {
          const library = await importSteamLibrary(steamId);
          if (!current()) return;
          const savedLayout = stored?.layout ?? null;
          const stillFits = layOutOnMap(mapRef.current, library, savedLayout) !== null;
          if (stillFits) {
            finish({ library, layout: savedLayout });
            return;
          }
          save({ library, layout: null });
          setShowing(false);
          setBusy('layout');
          const layout = await layOut(library);
          if (current()) finish({ library, layout });
        } catch (caught) {
          if (current()) fail(caught);
        }
      })();
    },
    [stored, begin, save, layOut, finish, fail],
  );

  const show = useCallback(() => {
    if (!stored || !mapRef.current) return;
    if (layOutOnMap(mapRef.current, stored.library, stored.layout)) {
      setError('');
      setShowing(true);
      return;
    }
    const current = begin('layout');
    layOut(stored.library)
      .then((layout) => {
        if (current()) finish({ library: stored.library, layout });
      })
      .catch((caught: unknown) => {
        if (current()) fail(caught);
      });
  }, [stored, begin, layOut, finish, fail]);

  const hide = useCallback(() => {
    latest.current += 1;
    setShowing(false);
    setBusy(null);
  }, []);

  const clear = useCallback(() => {
    hide();
    libraryStore.clear();
    setStored(null);
    setHighlight(false);
    setError('');
  }, [hide]);

  return {
    overlay,
    games: showing ? laidOut?.games ?? null : null,
    highlight,
    setHighlight,
    mapReady: map !== null,
    counts: stored?.library.counts ?? null,
    savedCount: stored?.library.games.length ?? 0,
    busy,
    error,
    load,
    show,
    hide,
    clear,
  };
}
