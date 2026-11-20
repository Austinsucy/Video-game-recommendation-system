import { API_BASE_URL, isNumber, isRecord, isString } from './api';

export interface LibraryCounts {
  owned: number;
  onMap: number;
  offMap: number;
  notInDataset: number;
}

export interface LibraryGame {
  gameId: number;
  /** Steam's playtime_forever. */
  minutes: number;
}

/** What localStorage keeps (SEC 4). There is no field for a Steam ID. */
export interface SavedLibrary {
  games: LibraryGame[];
  counts: LibraryCounts;
}

export interface LibraryLayout {
  mapVersion: string;
  positions: { gameId: number; x: number; y: number }[];
}

export interface StoredLibrary {
  library: SavedLibrary;
  layout: LibraryLayout | null;
}

const FALLBACK_MESSAGE =
  'The Steam library service could not be reached. Check your connection, then try again.';

/** `message` is ready to show: the server's sentence, or one fixed fallback. */
export class LibraryRequestError extends Error {}

const STORAGE_KEY = 'game-map-steam-library';

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isGameId = (value: unknown): value is number => isCount(value) && value > 0;

function parseCounts(value: unknown): LibraryCounts | null {
  if (!isRecord(value)) return null;
  const { owned, onMap, offMap, notInDataset } = value;
  if (!isCount(owned) || !isCount(onMap) || !isCount(offMap) || !isCount(notInDataset)) return null;
  return { owned, onMap, offMap, notInDataset };
}

function parseSavedLibrary(value: unknown): SavedLibrary | null {
  if (!isRecord(value)) return null;
  const counts = parseCounts(value.counts);
  if (!counts || !Array.isArray(value.games)) return null;
  const games: LibraryGame[] = [];
  for (const game of value.games) {
    if (!isRecord(game)) return null;
    const { gameId, minutes } = game;
    if (!isGameId(gameId) || !isCount(minutes)) return null;
    games.push({ gameId, minutes });
  }
  return { games, counts };
}

function parseLayout(value: unknown): LibraryLayout | null {
  if (!isRecord(value)) return null;
  const { mapVersion, positions } = value;
  if (!isString(mapVersion) || !mapVersion || !Array.isArray(positions)) return null;
  const parsed: LibraryLayout['positions'] = [];
  for (const position of positions) {
    if (!isRecord(position)) return null;
    const { gameId, x, y } = position;
    if (!isGameId(gameId) || !isNumber(x) || !isNumber(y)) return null;
    parsed.push({ gameId, x, y });
  }
  return { mapVersion, positions: parsed };
}

async function post(path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new LibraryRequestError(FALLBACK_MESSAGE);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new LibraryRequestError(FALLBACK_MESSAGE);
  }
  if (!response.ok) {
    const detail = isRecord(data) ? data.detail : null;
    const message = isRecord(detail) ? detail.message : null;
    throw new LibraryRequestError(
      isString(message) && message ? message : FALLBACK_MESSAGE,
    );
  }
  return data;
}

/** SI 1: POST /library/steam. The Steam ID is sent here and nowhere else. */
export async function importSteamLibrary(steamId: string): Promise<SavedLibrary> {
  const library = parseSavedLibrary(await post('/library/steam', { steamId }));
  if (!library) throw new LibraryRequestError(FALLBACK_MESSAGE);
  return library;
}

/** SI 1: POST /library/map. Positions for the games on the active map. */
export async function layoutLibrary(gameIds: number[]): Promise<LibraryLayout> {
  const layout = parseLayout(await post('/library/map', { gameIds }));
  if (!layout) throw new LibraryRequestError(FALLBACK_MESSAGE);
  return layout;
}

function parseStored(raw: string): StoredLibrary | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const library = parseSavedLibrary(value.library);
  if (!library) return null;
  return { library, layout: value.layout === null ? null : parseLayout(value.layout) };
}

export const libraryStore = {
  read(): StoredLibrary | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const stored = parseStored(raw);
      if (!stored) libraryStore.clear();
      return stored;
    } catch {
      return null;
    }
  },
  write(value: StoredLibrary) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {
      // Not saved; the library still shows until the page is closed.
    }
  },
  clear() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage is blocked, so nothing was saved to remove.
    }
  },
};
