import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MapData, MapGame } from '../services/gameService';
import {
  importSteamLibrary,
  layoutLibrary,
  libraryStore,
  LibraryRequestError,
  type LibraryCounts,
  type LibraryLayout,
  type StoredLibrary,
} from '../services/steamLibraryService';

const STALE_MAP_MESSAGE = 'The map has been updated. Reload the page, then try again.';
const UNEXPECTED_MESSAGE = 'Something went wrong while loading your library. Try again.';

export interface SteamLibraryState {
  games: MapGame[] | null;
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

/** Each game is the MapGame from map.db with x and y replaced by the layout's. */
function join(map: MapData | null, layout: LibraryLayout | null): MapGame[] | null {
  if (!map || !layout || layout.mapVersion !== map.version) return null;
  const byId = new Map(map.games.map((game) => [game.id, game]));
  const games: MapGame[] = [];
  for (const { gameId, x, y } of layout.positions) {
    const game = byId.get(gameId);
    if (!game) return null;
    games.push({ ...game, x, y });
  }
  return games.length > 0 ? games : null;
}

/** SI 1: the Steam library and its "My library" map, kept apart from the full map. */
export function useSteamLibrary(map: MapData | null): SteamLibraryState {
  const [stored, setStored] = useState<StoredLibrary | null>(() => libraryStore.read());
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState<SteamLibraryState['busy']>(null);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const mapRef = useRef(map);

  useEffect(() => {
    mapRef.current = map;
  }, [map]);

  const games = useMemo(
    () => (showing ? join(map, stored?.layout ?? null) : null),
    [map, stored, showing],
  );

  /** Starts a request and returns a check that turns false once something newer began. */
  const begin = useCallback((kind: 'steam' | 'layout') => {
    const id = ++latest.current;
    setBusy(kind);
    setError('');
    return () => id === latest.current;
  }, []);

  const finish = useCallback((next: StoredLibrary) => {
    libraryStore.write(next);
    setStored(next);
    setShowing(true);
    setBusy(null);
  }, []);

  const fail = useCallback((caught: unknown) => {
    setError(caught instanceof LibraryRequestError ? caught.message : UNEXPECTED_MESSAGE);
    setBusy(null);
  }, []);

  const layOut = useCallback(
    async (gameIds: number[]) => {
      const layout = await layoutLibrary(gameIds);
      if (!join(mapRef.current, layout)) throw new LibraryRequestError(STALE_MAP_MESSAGE);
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
          setBusy('layout');
          const layout = await layOut(library.gameIds);
          if (current()) finish({ library, layout });
        } catch (caught) {
          if (current()) fail(caught);
        }
      })();
    },
    [begin, layOut, finish, fail],
  );

  const show = useCallback(() => {
    if (!stored || !mapRef.current) return;
    if (join(mapRef.current, stored.layout)) {
      setError('');
      setShowing(true);
      return;
    }
    const current = begin('layout');
    layOut(stored.library.gameIds)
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
    setError('');
  }, [hide]);

  return {
    games,
    mapReady: map !== null,
    counts: stored?.library.counts ?? null,
    savedCount: stored?.library.gameIds.length ?? 0,
    busy,
    error,
    load,
    show,
    hide,
    clear,
  };
}
