import type { MapGame } from '../../services/gameService';
import type { DotData } from './dotLayer';
import { hexToRgb } from './mapPalette';
import { dotScale, logScores, PointGrid, popularityScores } from './mapScale';
import type { Box } from './mapView';

/** Where one library game sits on the "My library" map. */
export interface LibrarySpot {
  x: number;
  y: number;
}

/**
 * A saved Steam library as the map draws it over the published games (SI 1).
 * 'members' only knows which games are in the library, which is enough to
 * highlight them. 'laidOut' also places each one on the "My library" map and
 * has the minutes played, which size the dots there.
 */
export type LibraryOverlay =
  | { kind: 'members'; ids: ReadonlySet<number> }
  | {
    kind: 'laidOut';
    positions: ReadonlyMap<number, LibrarySpot>;
    minutes: ReadonlyMap<number, number>;
  };

/**
 * The 0 to 1 size score of each library game by index into `games`: minutes
 * played, or popularity among the library's games when none has playtime.
 * Never a mix of the two, since their scales differ.
 */
function librarySizes(games: MapGame[], members: number[], minutes: ReadonlyMap<number, number>): Float32Array {
  const played = members.map((g) => minutes.get(games[g].id) ?? 0);
  const scores = played.some((m) => m > 0) ? logScores(played) : popularityScores(members.map((g) => games[g]));
  const byIndex = new Float32Array(games.length);
  members.forEach((g, i) => { byIndex[g] = scores[i]; });
  return byIndex;
}

/** One scene's positions and sizes, for everything that reads where a game is. */
export interface SceneGeometry {
  /** Model coordinates and radius multipliers by draw index. */
  xs: Float32Array;
  ys: Float32Array;
  scales: Float32Array;
  /** The 0 to 1 score behind each dot's size, by draw index. It also sizes the labels. */
  sizes: Float32Array;
  /** The scene's games as draw indexes, largest first: the order labels are tried in. */
  bySize: Int32Array;
  /** The scene shows the dots from this draw index on. */
  first: number;
  /** How many games the scene shows. Picks the dot size formula (see mapScale). */
  gameCount: number;
  bounds: Box;
  maxScale: number;
  /** Calls `visit` with the draw index of every game of the scene in the cells around (x, y). */
  near(x: number, y: number, radius: number, visit: (d: number) => void): void;
}

export interface LibraryScene extends SceneGeometry {
  /** The box around the library's games where they sit on the full map. */
  home: Box;
}

export interface DotModel {
  data: DotData;
  /** Cluster colour by draw index. */
  hexColors: string[];
  gameAt(d: number): MapGame;
  drawIndexById: ReadonlyMap<number, number>;
  full: SceneGeometry;
  /** The "My library" map, or null without a laid out library. */
  library: LibraryScene | null;
}

function boundsOf(xs: Float32Array, ys: Float32Array, first: number): Box {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let d = first; d < xs.length; d++) {
    minX = Math.min(minX, xs[d]); maxX = Math.max(maxX, xs[d]);
    minY = Math.min(minY, ys[d]); maxY = Math.max(maxY, ys[d]);
  }
  return [minX, minY, maxX, maxY];
}

function sceneGeometry(
  xs: Float32Array, ys: Float32Array, scales: Float32Array, sizes: Float32Array,
  bySize: Int32Array, first: number,
): SceneGeometry {
  const grid = new PointGrid(xs.subarray(first), ys.subarray(first));
  let maxScale = 0;
  for (let d = first; d < xs.length; d++) maxScale = Math.max(maxScale, scales[d]);
  return {
    xs, ys, scales, sizes, bySize, first,
    gameCount: xs.length - first,
    bounds: boundsOf(xs, ys, first),
    maxScale,
    near: (x, y, radius, visit) => grid.query(x, y, radius, (i) => visit(i + first)),
  };
}

/**
 * Puts the games in draw order and works out both scenes. Games outside the
 * library come first, least reviewed first. The library's games come last.
 */
export function buildDotModel(games: MapGame[], library: LibraryOverlay | null): DotModel {
  const n = games.length;
  const popularity = popularityScores(games);
  const positions = library?.kind === 'laidOut' ? library.positions : null;
  const memberIds = library?.kind === 'members' ? library.ids : positions;

  const byPopularity = (a: number, b: number) => popularity[a] - popularity[b] || games[b].id - games[a].id;
  const others: number[] = [];
  const members: number[] = [];
  for (let g = 0; g < n; g++) (memberIds?.has(games[g].id) ? members : others).push(g);
  others.sort(byPopularity);
  const librarySize = library?.kind === 'laidOut' ? librarySizes(games, members, library.minutes) : popularity;
  members.sort((a, b) => librarySize[a] - librarySize[b] || byPopularity(a, b));
  const order = [...others, ...members];
  const memberStart = others.length;

  const data: DotData = {
    xs: new Float32Array(n),
    ys: new Float32Array(n),
    scales: new Float32Array(n),
    xs2: new Float32Array(n),
    ys2: new Float32Array(n),
    scales2: new Float32Array(n),
    colors: new Float32Array(n * 3),
    fades: new Float32Array(n).fill(1),
    memberStart,
  };
  const sizes = new Float32Array(n);
  const sizes2 = new Float32Array(n);
  const hexColors: string[] = [];
  const drawIndexById = new Map<number, number>();
  order.forEach((g, d) => {
    const game = games[g];
    const spot = positions?.get(game.id);
    data.xs[d] = game.x;
    data.ys[d] = game.y;
    sizes[d] = popularity[g];
    data.scales[d] = dotScale(popularity[g], n);
    data.xs2[d] = spot?.x ?? game.x;
    data.ys2[d] = spot?.y ?? game.y;
    sizes2[d] = spot ? librarySize[g] : popularity[g];
    data.scales2[d] = spot ? dotScale(librarySize[g], members.length) : data.scales[d];
    data.colors.set(hexToRgb(game.clusterColor), d * 3);
    hexColors.push(game.clusterColor);
    drawIndexById.set(game.id, d);
  });
  const gameAt = (d: number) => games[order[d]];

  const byFullSize = Int32Array.from(order, (_, d) => d)
    .sort((a, b) => sizes[b] - sizes[a] || gameAt(a).id - gameAt(b).id);
  const byLibrarySize = Int32Array.from(members, (_, i) => n - 1 - i);

  return {
    data,
    hexColors,
    gameAt,
    drawIndexById,
    full: sceneGeometry(data.xs, data.ys, data.scales, sizes, byFullSize, 0),
    library: positions && members.length > 0
      ? {
        ...sceneGeometry(data.xs2, data.ys2, data.scales2, sizes2, byLibrarySize, memberStart),
        home: boundsOf(data.xs, data.ys, memberStart),
      }
      : null,
  };
}
