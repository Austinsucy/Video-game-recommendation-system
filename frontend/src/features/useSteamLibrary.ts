import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LibraryOverlay } from '../components/map/dotModel';
import type { MapScene } from '../components/map/transition';
import type { MapData } from '../services/gameService';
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
  /** 'library' from the moment "My library" is asked for, once its layout is ready, until it is left. */
  scene: MapScene;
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

/** Whether a saved layout still places exactly this library's games on this map version. */
export function layoutFits(map: MapData, library: SavedLibrary, layout: LibraryLayout | null): layout is LibraryLayout {
  if (!layout || layout.mapVersion !== map.version) return false;
  const { positions } = layout;
  if (positions.length === 0 || positions.length !== library.games.length) return false;
  const onMap = new Set(map.games.map((game) => game.id));
  const placed = new Set(positions.map((position) => position.gameId));
  return placed.size === positions.length
    && positions.every((position) => onMap.has(position.gameId))
    && library.games.every((game) => placed.has(game.gameId));
}

function laidOutOverlay(library: SavedLibrary, layout: LibraryLayout): LibraryOverlay {
  return {
    kind: 'laidOut',
    positions: new Map(layout.positions.map(({ gameId, x, y }) => [gameId, { x, y }])),
    minutes: new Map(library.games.map((game) => [game.gameId, game.minutes])),
  };
}

/** The library without games a republished map no longer has; they count as off the map. */
function withoutMissingGames(library: SavedLibrary, map: MapData): SavedLibrary {
  const onMap = new Set(map.games.map((game) => game.id));
  const games = library.games.filter((game) => onMap.has(game.gameId));
  const dropped = library.games.length - games.length;
  const { counts } = library;
  return { games, counts: { ...counts, onMap: counts.onMap - dropped, offMap: counts.offMap + dropped } };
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

  const overlay = useMemo<LibraryOverlay | null>(() => {
    if (!map || !stored) return null;
    if (layoutFits(map, stored.library, stored.layout)) return laidOutOverlay(stored.library, stored.layout);
    return { kind: 'members', ids: new Set(stored.library.games.map((game) => game.gameId)) };
  }, [map, stored]);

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
      if (!mapRef.current || !layoutFits(mapRef.current, library, layout)) {
        throw new LibraryRequestError(STALE_MAP_MESSAGE);
      }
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
          if (mapRef.current && layoutFits(mapRef.current, library, savedLayout)) {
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
    if (overlay?.kind === 'laidOut') {
      setError('');
      setShowing(true);
      return;
    }
    const library = withoutMissingGames(stored.library, mapRef.current);
    const current = begin('layout');
    layOut(library)
      .then((layout) => {
        if (current()) finish({ library, layout });
      })
      .catch((caught: unknown) => {
        if (current()) fail(caught);
      });
  }, [stored, overlay, begin, layOut, finish, fail]);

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
    scene: showing && overlay?.kind === 'laidOut' ? 'library' : 'full',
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
