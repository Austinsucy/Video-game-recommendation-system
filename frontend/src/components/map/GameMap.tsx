import '@fontsource/lexend/600.css';
import { useEffect, useImperativeHandle, useMemo, useRef, type Ref } from 'react';
import { matchesGenre } from '../../features/genreFilter';
import type { GameSummary, MapGame } from '../../services/gameService';
import type { ThemeMode } from '../../theme';
import { createDotLayer, drawDots2d, FADED_OPACITY, type DotView } from './dotLayer';
import { buildDotModel, type LibraryOverlay, type SceneGeometry } from './dotModel';
import { hexToRgb, readPalette, type MapPalette } from './mapPalette';
import { baseRadius, labelSize } from './mapScale';
import { easeInOut, easeOut, glideView, viewForBox, type Box, type View } from './mapView';
import { isDark, regionAnchors, regionTextColor, type RegionAnchor } from './regionLabels';
import {
  REST, sampleTransition, type MapScene, type SceneBlend, type SceneState, type SceneTransition,
} from './transition';

// The map draws its own dots (WebGL, see dotLayer.ts) and labels (Canvas 2D)
// instead of using Cytoscape. Cytoscape walks every node in JavaScript on each
// frame, which held 72,746 games to about 1–5 fps; see docs/decisions.md.
// The look follows the Tag Vector Lab: dot and label size by Steam reviews,
// translucent dots, and labels only for the most reviewed games on screen.

/** Map actions other components can call (toolbar, search, future features). */
export interface GameMapHandle {
  zoomIn(): void;
  zoomOut(): void;
  /** Fit every game on screen. */
  resetView(): void;
  /**
   * Pan and zoom to a game, e.g. after a search (SB 1) or scan (SC 1).
   * `obscured` gives the width in px covered by panels on each side; the
   * game is centred in the strip between them.
   */
  focusGame(id: number, obscured?: Partial<Obscured>): void;
  /** Jump to the end of a running switch between the full map and "My library". */
  skipTransition(): void;
  /** Move keyboard focus to the map. */
  focus(): void;
}

interface GameMapProps {
  /** Every game on the published map. Both scenes draw from these same dots. */
  games: MapGame[];
  /** The saved Steam library, or null when there is none (SI 1). */
  library: LibraryOverlay | null;
  /** 'library' shows only the library's games, on their own layout. It needs a laid out library. */
  scene: MapScene;
  /** On the full map, fades the games outside the library and rings the library's games. */
  highlightLibrary: boolean;
  /** Called with true when a switch between the scenes starts to animate and false when it ends. */
  onTransitionChange: (running: boolean) => void;
  selectedId: number | null;
  /**
   * The selected game's similar games, once they have loaded. The map draws a
   * line to each one and moves to show them all.
   */
  similarGames: GameSummary[] | undefined;
  /** Width in px covered by a panel on the left (feature panels). */
  obscuredLeft: number;
  /** Width in px covered by a panel on the right (game information). */
  obscuredRight: number;
  onSelectGame: (game: MapGame) => void;
  /** A click on empty map, as opposed to a drag. */
  onClickBackground: () => void;
  /** Games outside this genre are faded and lose their labels; '' shows all (GV 1). */
  selectedGenre: string;
  /**
   * Cluster names to write over each cluster's area on the full map when
   * zoomed out, or null for no region labels (no names for this map version).
   */
  clusterNames: ReadonlyMap<number, string> | null;
  /** Redraws the labels and highlights in the new theme's colors. */
  themeMode: ThemeMode;
  ref?: Ref<GameMapHandle>;
}

const FIT_PADDING = 40;
const MIN_ZOOM_FACTOR = 0.6; // relative to the fitted zoom
const MAX_ZOOM_FACTOR = 30;
const FOCUS_ZOOM_FACTOR = 5;
const WEB_PADDING = 90;
const WEB_GROW_MS = 420; // each line's growth
const WEB_STAGGER_MS = 22; // delay between one line starting and the next
const WEB_FADE_MS = 150;
const WEB_DIM = 0.6; // how much a selection dims the map, its dots and its labels (0 to 1)
const WEB_LABELS = 6; // most similar games labelled at the end of their line
const GLIDE_MS = 900; // the slower camera move to a game or its web
const ZOOM_STEP = 1.5; // per +/− key press or button click
// Wheel zoom per pixel of scroll. Trackpad pinches arrive as Ctrl+wheel
// events with much smaller deltas, so they get a faster rate.
const WHEEL_ZOOM_RATE = 0.0015;
const PINCH_ZOOM_RATE = 0.012;
const WHEEL_LINE_ZOOM_RATE = 0.05; // wheels that scroll by lines, not pixels
const KEY_PAN_STEP = 80;
const MIN_VISIBLE_STRIP = 240; // px of map width kept clear when centring between panels
const PAN_MARGIN = 120; // px of the map that must stay on screen (bounded pan)
const ANIMATION_MS = 200;
const CLICK_SLOP = 5; // px a press may move and still count as a click
const HIT_SLOP = 2; // px around a dot that still counts as on it
const MIN_HIT_RADIUS = 4;
const LABELS_OVERVIEW = 25; // most reviewed games labelled at the fitted zoom
const LABELS_ZOOMED = 40;
const LABEL_BOTTOM_MARGIN = 8; // px kept clear between labels and the bottom edge
// Region labels (cluster names over their areas) are fully shown up to
// REGION_FULL x the fitted zoom and gone by REGION_GONE x, where the game
// labels take over.
const REGION_FULL = 1.4;
const REGION_GONE = 3;
// Region labels use their own typeface (Lexend) and their cluster's color,
// larger than game labels, so they read as areas rather than places.
const REGION_FONT = '600 17px "Lexend", "Segoe UI", system-ui, sans-serif';
const REGION_OPACITY = 0.88;
const REGION_LINE_HEIGHT = 21;
const REGION_MAX_WIDTH = 230; // px; longer names wrap onto a second line
const REGION_SHIFTS = [0, -22, 22, -44, 44]; // px tried, in order, when a region label would overlap another

const FONT_FAMILY = '"Inter", "Segoe UI", system-ui, sans-serif';

/** Width in px covered by floating panels on each side of the map. */
export interface Obscured {
  left: number;
  right: number;
}

interface MapController {
  zoomAround(factor: number, x: number, y: number, animate: boolean): void;
  /** Zoom toward the mouse when it is over the map, else the centre. */
  zoomAtPointer(factor: number): void;
  fit(): void;
  focusGame(id: number, obscured: Obscured): void;
  setWeb(selectedId: number | null, similarGames: GameSummary[] | undefined, obscured: Obscured): void;
  setGenre(genre: string): void;
  setScene(library: LibraryOverlay | null, scene: MapScene): void;
  setHighlight(on: boolean): void;
  skipTransition(): void;
  render(): void;
}

/** A horizontal band of the canvas: `left` px from the left edge, `width` px wide. */
interface Strip {
  left: number;
  width: number;
}

/** The lines from one game to its similar games, as game ids. */
interface Web {
  source: number;
  targets: number[];
  startedAt: number;
  fadingSince: number | null;
}

function overlaps(box: Box, placed: Box[]) {
  return placed.some((p) => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1]);
}

export default function GameMap({
  games, library, scene, highlightLibrary, onTransitionChange,
  selectedId, similarGames, obscuredLeft, obscuredRight, selectedGenre, clusterNames,
  onSelectGame, onClickBackground, themeMode, ref,
}: GameMapProps) {
  const regions = useMemo(() => (clusterNames ? regionAnchors(games, clusterNames) : []), [games, clusterNames]);
  const regionsRef = useRef<RegionAnchor[]>(regions);
  const containerRef = useRef<HTMLDivElement>(null);
  const dotCanvasRef = useRef<HTMLCanvasElement>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<MapController | null>(null);
  const onSelectRef = useRef(onSelectGame);
  const onClickBackgroundRef = useRef(onClickBackground);
  const onTransitionChangeRef = useRef(onTransitionChange);
  const selectedIdRef = useRef(selectedId);
  const paletteRef = useRef<MapPalette | null>(null);

  useEffect(() => {
    onSelectRef.current = onSelectGame;
    onClickBackgroundRef.current = onClickBackground;
    onTransitionChangeRef.current = onTransitionChange;
  }, [onSelectGame, onClickBackground, onTransitionChange]);

  useEffect(() => {
    const container = containerRef.current;
    const dotCanvas = dotCanvasRef.current;
    const labelCanvas = labelCanvasRef.current;
    const context = labelCanvas?.getContext('2d');
    if (!container || !dotCanvas || !labelCanvas || !context) return;
    paletteRef.current ??= readPalette(container);

    let shownLibrary: LibraryOverlay | null = null;
    let model = buildDotModel(games, shownLibrary);
    let geometry: SceneGeometry = model.full;
    let state: SceneState = { kind: 'rest', scene: 'full' };
    let blend: SceneBlend = REST.full;
    let highlight = false;
    let genre = '';

    const dots = createDotLayer(dotCanvas, model.data); // null: draw dots in 2D instead

    // ---- View state
    let width = 0;
    let height = 0;
    let dpr = 1;
    let fitZoom = 1;
    let view: View = { zoom: 1, panX: 0, panY: 0 };
    let fitted = false;
    let hovered = -1;
    let frame = 0;
    let animation = 0;
    let web: Web | null = null;
    // Counts the user's own pans and zooms, so a web that arrives after one
    // does not move the view out from under them (GM 2).
    let userMoves = 0;
    let movesAtSelection = 0;
    let trackedSelection: number | null = null;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function clampZoom(zoom: number) {
      return Math.min(fitZoom * MAX_ZOOM_FACTOR, Math.max(fitZoom * MIN_ZOOM_FACTOR, zoom));
    }

    // The part of the map no panel covers, as a horizontal strip. On a very
    // narrow window, where that strip would be under MIN_VISIBLE_STRIP px
    // wide, both panel widths shrink by the same ratio to keep it usable.
    function visibleStrip({ left, right }: Obscured): Strip {
      const maxCovered = width - Math.min(MIN_VISIBLE_STRIP, width / 2);
      const covered = left + right;
      const ratio = covered > maxCovered ? maxCovered / covered : 1;
      const start = left * ratio;
      return { left: start, width: width - start - right * ratio };
    }

    function fitView(of = geometry): View {
      return viewForBox(of.bounds, { width, height }, FIT_PADDING);
    }

    // Zoom limits, and at least PAN_MARGIN px of the map on screen (bounded pan, GM 2).
    function clamp(next: View): View {
      const zoom = clampZoom(next.zoom);
      const scale = zoom / next.zoom;
      let { panX, panY } = next;
      if (scale !== 1) {
        panX = width / 2 - (width / 2 - panX) * scale;
        panY = height / 2 - (height / 2 - panY) * scale;
      }
      const marginX = Math.min(PAN_MARGIN, width / 2);
      const marginY = Math.min(PAN_MARGIN, height / 2);
      const [minX, minY, maxX, maxY] = geometry.bounds;
      const left = minX * zoom + panX, right = maxX * zoom + panX;
      const top = minY * zoom + panY, bottom = maxY * zoom + panY;
      if (right < marginX) panX += marginX - right;
      else if (left > width - marginX) panX += width - marginX - left;
      if (bottom < marginY) panY += marginY - bottom;
      else if (top > height - marginY) panY += height - marginY - top;
      return { zoom, panX, panY };
    }

    function setView(next: View) {
      view = clamp(next);
      render();
    }

    function stopAnimation() {
      cancelAnimationFrame(animation);
      animation = 0;
    }

    function enter(next: SceneState) {
      state = next;
      const scene = next.kind === 'rest' ? next.scene : next.transition.to;
      geometry = (scene === 'library' && model.library) || model.full;
      fitZoom = fitView().zoom;
    }

    function showAtRest(scene: MapScene) {
      const wasSwitching = state.kind === 'switching';
      stopAnimation();
      enter({ kind: 'rest', scene });
      blend = REST[scene];
      view = fitView();
      if (wasSwitching) onTransitionChangeRef.current(false);
      render();
    }

    function skipTransition() {
      if (state.kind === 'switching') showAtRest(state.transition.to);
    }

    function switchTo(to: MapScene) {
      skipTransition();
      const libraryScene = model.library;
      if (!dots || !libraryScene || !width || reducedMotion.matches) {
        showAtRest(to);
        return;
      }
      stopAnimation();
      setHovered(-1);
      const viewport = { width, height };
      const maxZoom = fitView(model.full).zoom * MAX_ZOOM_FACTOR;
      const transition: SceneTransition = {
        to,
        start: view,
        between: viewForBox(libraryScene.boundsOnFullMap, viewport, FIT_PADDING, (zoom) => Math.min(zoom, maxZoom)),
        end: fitView(to === 'library' ? libraryScene : model.full),
        viewport,
      };
      enter({ kind: 'switching', transition });
      onTransitionChangeRef.current(true);
      const startedAt = performance.now();
      const step = (now: number) => {
        const sample = sampleTransition(transition, now - startedAt);
        if (sample.phase === 'done') {
          showAtRest(to);
          return;
        }
        blend = sample.blend;
        view = sample.view;
        animation = requestAnimationFrame(step);
        draw();
      };
      animation = requestAnimationFrame(step);
    }

    function rebuild(next: LibraryOverlay | null) {
      setHovered(-1);
      shownLibrary = next;
      model = buildDotModel(games, next);
      enter(state);
      dots?.setData(model.data);
      applyGenre();
    }

    function applyGenre() {
      const { fades } = model.data;
      for (let d = 0; d < fades.length; d++) fades[d] = matchesGenre(model.gameAt(d), genre) ? 1 : FADED_OPACITY;
      dots?.updateFades();
    }

    function takeControl() {
      userMoves++;
      skipTransition();
      stopAnimation();
    }

    function animateTo(target: View, duration = ANIMATION_MS, ease = easeOut) {
      skipTransition();
      stopAnimation();
      const to = clamp(target);
      if (reducedMotion.matches) {
        setView(to);
        return;
      }
      const from = view;
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / duration);
        view = glideView(from, to, ease(t), { width, height });
        // Set before drawing: drawWeb reads it to know whether this loop will draw the next frame.
        animation = t < 1 ? requestAnimationFrame(step) : 0;
        draw();
      };
      animation = requestAnimationFrame(step);
    }

    function zoomedView(factor: number, x: number, y: number): View {
      const zoom = clampZoom(view.zoom * factor);
      const scale = zoom / view.zoom;
      return { zoom, panX: x - (x - view.panX) * scale, panY: y - (y - view.panY) * scale };
    }

    // ---- Drawing
    function render() {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          draw();
        });
      }
    }

    function radiusIn(of: SceneGeometry) {
      return baseRadius(view.zoom / fitView(of).zoom, of.gameCount);
    }

    function currentRadius() {
      const full = radiusIn(model.full);
      return full + (radiusIn(model.library ?? model.full) - full) * blend.morph;
    }

    function draw() {
      if (!width || !height) return;
      const colors = paletteRef.current ?? readPalette(container!);
      const dotView: DotView = {
        ...view,
        ...blend,
        baseRadius: currentRadius(),
        width,
        height,
        dpr,
        highlight: highlight ? blend.othersAlpha : 0,
        ringColor: hexToRgb(colors.selected),
      };
      context!.setTransform(dpr, 0, 0, dpr, 0, 0);
      context!.clearRect(0, 0, width, height);
      if (dots) dots.draw(dotView);
      else drawDots2d(context!, model.data, dotView, model.hexColors, colors.selected);
      if (state.kind === 'rest') drawOverlay(dotView, colors);
    }

    function shownIndex(id: number | null) {
      const d = model.drawIndexById.get(id ?? NaN);
      return d !== undefined && d >= geometry.firstShown ? d : -1;
    }

    function font(size: number, weight: number) {
      return `${weight} ${size}px ${FONT_FAMILY}`;
    }

    // Dims the map, then shoots a line from a game to each similar game, most
    // similar first. A web that is fading out belongs to the previous selection.
    // Returns how far the map is dimmed, 0 (not at all) to 1 (fully), so the
    // labels can dim with it.
    function drawWeb(ctx: CanvasRenderingContext2D, colors: MapPalette, radius: number): number {
      if (!web) return 0;
      const now = performance.now();
      const still = reducedMotion.matches;
      const fade = web.fadingSince === null ? 1 : still ? 0 : 1 - (now - web.fadingSince) / WEB_FADE_MS;
      const source = shownIndex(web.source);
      if (fade <= 0 || source < 0) {
        web = null;
        return 0;
      }
      const { zoom, panX, panY } = view;
      const elapsed = still ? Infinity : now - web.startedAt;
      const fromX = geometry.xs[source] * zoom + panX;
      const fromY = geometry.ys[source] * zoom + panY;
      let moving = web.fadingSince !== null;
      const dimmed = Math.min(1, elapsed / WEB_GROW_MS) * fade;

      ctx.globalAlpha = WEB_DIM * dimmed;
      ctx.fillStyle = colors.halo;
      ctx.fillRect(0, 0, width, height);

      web.targets.forEach((id, rank) => {
        const d = shownIndex(id);
        if (d < 0) return;
        const linear = Math.min(1, Math.max(0, (elapsed - rank * WEB_STAGGER_MS) / WEB_GROW_MS));
        if (linear < 1) moving = true;
        if (linear === 0) return;
        const grown = easeOut(linear);
        const x = geometry.xs[d] * zoom + panX;
        const y = geometry.ys[d] * zoom + panY;

        const gradient = ctx.createLinearGradient(fromX, fromY, x, y);
        gradient.addColorStop(0, model.hexColors[source]);
        gradient.addColorStop(1, model.hexColors[d]);
        ctx.globalAlpha = 0.9 * fade;
        ctx.lineWidth = 2;
        ctx.strokeStyle = gradient;
        ctx.beginPath();
        ctx.moveTo(fromX, fromY);
        ctx.lineTo(fromX + (x - fromX) * grown, fromY + (y - fromY) * grown);
        ctx.stroke();
        if (linear < 1) return;

        ctx.globalAlpha = fade;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(radius * geometry.scales[d], 3) + 1, 0, Math.PI * 2);
        ctx.fillStyle = model.hexColors[d];
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = colors.selected;
        ctx.stroke();
      });
      ctx.globalAlpha = 1;
      // A running camera animation already draws every frame.
      if (moving && !animation) render();
      return dimmed;
    }

    // A long name splits at the space nearest its middle, so both lines are similar widths.
    function regionLines(ctx: CanvasRenderingContext2D, text: string): string[] {
      if (ctx.measureText(text).width <= REGION_MAX_WIDTH) return [text];
      const spaces = [...text.matchAll(/ /g)].map((m) => m.index);
      if (spaces.length === 0) return [text];
      const split = spaces.reduce((best, i) => (Math.abs(i - text.length / 2) < Math.abs(best - text.length / 2) ? i : best));
      return [text.slice(0, split), text.slice(split + 1)];
    }

    // How zoomed out the full map is: 1 up to REGION_FULL x the fitted zoom,
    // 0 from REGION_GONE x. Region labels show by this much and popular game
    // labels by the rest, whether or not the cluster names are turned on.
    // Always 0 on the library scene, which keeps its game labels at every zoom.
    function overview() {
      if (geometry !== model.full) return 0;
      const zoomRatio = view.zoom / fitZoom;
      return Math.max(0, Math.min(1, 1 - (zoomRatio - REGION_FULL) / (REGION_GONE - REGION_FULL)));
    }

    // How strongly region labels show: 0 when there are none (turned off, or
    // no names for this map version).
    function regionStrength() {
      return regionsRef.current.length === 0 ? 0 : overview();
    }

    // Cluster names over their areas, like regions on a paper map. Only on the
    // full map, fading out as the user zooms in. They claim their space before
    // the game labels, which then avoid them. `alpha` dims them with the map
    // while a game is selected.
    function drawRegions(ctx: CanvasRenderingContext2D, colors: MapPalette, placed: Box[], labelBottom: number, alpha: number) {
      const anchors = regionsRef.current;
      const strength = regionStrength();
      if (strength <= 0) return;

      ctx.save();
      ctx.font = REGION_FONT;
      ctx.textAlign = 'center';
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      const darkMap = isDark(colors.halo);
      // Faint labels (mostly faded out) no longer push game labels away.
      const regionBoxes: Box[] = [];
      for (const anchor of anchors) {
        const x = anchor.x * view.zoom + view.panX;
        const y = anchor.y * view.zoom + view.panY;
        const lines = regionLines(ctx, anchor.name);
        const half = Math.max(...lines.map((line) => ctx.measureText(line).width)) / 2;
        const textHeight = lines.length * REGION_LINE_HEIGHT;
        // Where two regions' spots are close, slide the later label up or
        // down a little rather than dropping it.
        let box: Box | null = null;
        let top = 0;
        for (const shift of REGION_SHIFTS) {
          top = y - textHeight / 2 + shift;
          const tried: Box = [x - half - 4, top - 2, x + half + 4, top + textHeight + 2];
          if (tried[2] < 0 || tried[0] > width || tried[3] < 0 || tried[1] > labelBottom) continue;
          if (overlaps(tried, placed) || overlaps(tried, regionBoxes)) continue;
          box = tried;
          break;
        }
        if (!box) continue;
        regionBoxes.push(box);
        if (strength >= 0.5) placed.push(box);
        ctx.globalAlpha = REGION_OPACITY * strength * alpha;
        // A soft glow in the background color keeps the text readable over
        // busy dots without the heavy outline a thick stroke gives; a thin
        // stroke on top keeps the letter edges crisp.
        const fill = regionTextColor(anchor.color, darkMap);
        lines.forEach((line, i) => {
          const ly = top + REGION_LINE_HEIGHT * (i + 0.5);
          ctx.shadowColor = colors.halo;
          ctx.shadowBlur = 8;
          ctx.fillStyle = colors.halo;
          ctx.fillText(line, x, ly);
          ctx.shadowBlur = 0;
          ctx.strokeStyle = colors.halo;
          ctx.strokeText(line, x, ly);
          ctx.fillStyle = fill;
          ctx.fillText(line, x, ly);
        });
      }
      ctx.restore();
    }

    function drawOverlay(dotView: DotView, colors: MapPalette) {
      const ctx = context!;
      const { zoom, panX, panY } = view;
      const radius = dotView.baseRadius;
      const selected = shownIndex(selectedIdRef.current);
      const labelBottom = height - LABEL_BOTTOM_MARGIN;
      const placed: Box[] = [];
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';

      // While a game is selected, the map dims and so do the labels, except
      // those of the selected game and its similar games.
      const dimmed = drawWeb(ctx, colors, radius);
      const dimmedAlpha = 1 - WEB_DIM * dimmed;
      const inWeb = new Set(web && dimmed > 0 ? [web.source, ...web.targets] : []);

      // Selected and hovered games get a tooltip-style label, reserved first so
      // the popular labels avoid them.
      const tips: { d: number; box: Box; textX: number; y: number; weight: number }[] = [];
      for (const [d, weight] of [[selected, 600], [hovered, 500]] as const) {
        if (d < 0 || tips.some((tip) => tip.d === d)) continue;
        const x = geometry.xs[d] * zoom + panX;
        const y = geometry.ys[d] * zoom + panY;
        const r = Math.max(radius * geometry.scales[d], d === selected ? 7.5 : MIN_HIT_RADIUS);
        ctx.font = font(12, weight);
        const textWidth = ctx.measureText(model.gameAt(d).title).width;
        let textX = x + r + 8;
        if (textX + textWidth + 6 > width) textX = x - r - 8 - textWidth; // flip left at the edge
        const box: Box = [textX - 5, y - 11, textX + textWidth + 5, y + 11];
        placed.push(box);
        tips.push({ d, box, textX, y, weight });
      }

      // The most similar games get a label once their line reaches them, so
      // the web says where it points. Up to WEB_LABELS, most similar first,
      // skipping any that would overlap a label already placed. They claim
      // their space before the region and popular labels.
      const webLabelled = new Set<number>();
      if (web && dimmed > 0) {
        const elapsed = reducedMotion.matches ? Infinity : performance.now() - web.startedAt;
        ctx.font = font(12, 600);
        ctx.globalAlpha = dimmed;
        for (const [rank, id] of web.targets.entries()) {
          if (webLabelled.size >= WEB_LABELS) break;
          const d = shownIndex(id);
          if (d < 0 || d === hovered || elapsed < rank * WEB_STAGGER_MS + WEB_GROW_MS) continue;
          const x = geometry.xs[d] * zoom + panX;
          const y = geometry.ys[d] * zoom + panY;
          if (x < 0 || x > width || y < 0 || y > labelBottom) continue;
          const r = Math.max(radius * geometry.scales[d], 3) + 1;
          const title = model.gameAt(d).title;
          const textWidth = ctx.measureText(title).width;
          let textX = x + r + 5;
          if (textX + textWidth + 4 > width) textX = x - r - 5 - textWidth; // flip left at the edge
          const box: Box = [textX - 2, y - 8, textX + textWidth + 2, y + 8];
          if (box[3] > labelBottom || overlaps(box, placed)) continue;
          placed.push(box);
          webLabelled.add(d);
          ctx.lineWidth = 3;
          ctx.strokeStyle = colors.halo;
          ctx.strokeText(title, textX, y);
          ctx.fillStyle = colors.text;
          ctx.fillText(title, textX, y);
        }
        ctx.globalAlpha = 1;
      }

      drawRegions(ctx, colors, placed, labelBottom, dimmedAlpha);

      // Popular game labels are hidden when zoomed out and fade in as you zoom
      // in, crossing over with the region labels when those are on.
      // Selected, hovered and similar-game labels above are not affected.
      const gameLabels = 1 - overview();
      const limit = gameLabels <= 0 ? 0 : view.zoom > fitZoom * 1.05 ? LABELS_ZOOMED : LABELS_OVERVIEW;
      const { fades, memberStart } = model.data;
      const firstLabelled = dotView.highlight > 0 ? memberStart : 0;
      let taken = 0;
      for (const d of geometry.bySize) {
        if (taken >= limit) break;
        if (d === selected || d === hovered || webLabelled.has(d) || d < firstLabelled || fades[d] < 1) continue;
        const x = geometry.xs[d] * zoom + panX;
        const y = geometry.ys[d] * zoom + panY;
        if (x < 0 || y < 0 || x > width || y > labelBottom) continue;
        taken++;
        const size = labelSize(geometry.sizes[d]);
        const title = model.gameAt(d).title;
        ctx.font = font(size, size >= 16 ? 700 : size >= 14 ? 600 : 500);
        const textX = x + radius * geometry.scales[d] + 4;
        const box: Box = [textX - 2, y - size * 0.6, textX + ctx.measureText(title).width + 2, y + size * 0.6];
        if (box[3] > labelBottom || overlaps(box, placed)) continue;
        placed.push(box);
        ctx.globalAlpha = (inWeb.has(model.gameAt(d).id) ? 1 : dimmedAlpha) * gameLabels;
        ctx.lineWidth = size >= 14 ? Math.max(3, size / 5) : 2.5;
        ctx.strokeStyle = colors.halo;
        ctx.strokeText(title, textX, y);
        ctx.fillStyle = size >= 14 ? colors.text : colors.muted;
        ctx.fillText(title, textX, y);
      }
      ctx.globalAlpha = 1;

      // Hovered and selected dots, drawn opaque above the rest.
      for (const { d } of tips) {
        const x = geometry.xs[d] * zoom + panX;
        const y = geometry.ys[d] * zoom + panY;
        const r = radius * geometry.scales[d];
        ctx.beginPath();
        if (d === selected) {
          // Size and outline change too, so selection does not rely on color (ACC 3).
          const sr = Math.max(r + 1.5, 7.5);
          ctx.fillStyle = colors.selectedUnderlay;
          ctx.arc(x, y, sr + 7, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(x, y, sr, 0, Math.PI * 2);
          ctx.fillStyle = model.hexColors[d];
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = colors.selected;
        } else {
          ctx.arc(x, y, Math.max(r, MIN_HIT_RADIUS), 0, Math.PI * 2);
          ctx.fillStyle = model.hexColors[d];
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = colors.text;
        }
        ctx.stroke();
      }
      for (const { d, box, textX, y, weight } of tips) {
        ctx.beginPath();
        ctx.roundRect(box[0], box[1], box[2] - box[0], box[3] - box[1], 4);
        ctx.fillStyle = colors.tipBackground;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = colors.tipBorder;
        ctx.stroke();
        ctx.font = font(12, weight);
        ctx.fillStyle = colors.text;
        ctx.fillText(model.gameAt(d).title, textX, y);
      }
    }

    // ---- Hit testing: the topmost dot under the pointer.
    function hitTest(x: number, y: number): number {
      if (state.kind === 'switching') return -1;
      const radius = currentRadius();
      const reach = (Math.max(radius * geometry.maxScale, MIN_HIT_RADIUS) + HIT_SLOP) / view.zoom;
      const mx = (x - view.panX) / view.zoom;
      const my = (y - view.panY) / view.zoom;
      let best = -1;
      geometry.near(mx, my, reach, (d) => {
        if (d <= best) return;
        const dx = geometry.xs[d] * view.zoom + view.panX - x;
        const dy = geometry.ys[d] * view.zoom + view.panY - y;
        const r = Math.max(radius * geometry.scales[d], MIN_HIT_RADIUS) + HIT_SLOP;
        if (dx * dx + dy * dy <= r * r) best = d;
      });
      return best;
    }

    function setHovered(d: number) {
      if (d === hovered) return;
      hovered = d;
      container!.style.cursor = d >= 0 ? 'pointer' : '';
      render();
    }

    // ---- Pointer input: drag to pan, pinch or wheel to zoom, click to select.
    const pointers = new Map<number, { x: number; y: number }>();
    let travel = 0;
    let pinchDistance = 0;

    function local(event: PointerEvent | WheelEvent) {
      const rect = container!.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function pinchState() {
      const [a, b] = [...pointers.values()];
      return { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }

    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;
      const skipsSwitch = state.kind === 'switching';
      takeControl();
      try {
        container!.setPointerCapture(event.pointerId); // keep dragging when the pointer leaves the map
      } catch {
        // The pointer is already gone; the drag still works inside the map.
      }
      pointers.set(event.pointerId, local(event));
      const cannotBeClick = pointers.size > 1 || skipsSwitch;
      travel = cannotBeClick ? CLICK_SLOP : 0;
      if (pointers.size === 2) pinchDistance = pinchState().distance;
    }

    // Last mouse position over the map, for the +/− keys.
    let pointer: { x: number; y: number } | null = null;

    function onPointerMove(event: PointerEvent) {
      const point = local(event);
      if (event.pointerType === 'mouse') pointer = point;
      const last = pointers.get(event.pointerId);
      if (!last) {
        if (event.pointerType === 'mouse') setHovered(hitTest(point.x, point.y));
        return;
      }
      if (pointers.size === 1) {
        const dx = point.x - last.x;
        const dy = point.y - last.y;
        travel += Math.hypot(dx, dy);
        pointers.set(event.pointerId, point);
        if (travel >= CLICK_SLOP) {
          takeControl();
          setHovered(-1);
          setView({ ...view, panX: view.panX + dx, panY: view.panY + dy });
        }
      } else if (pointers.size === 2) {
        takeControl();
        const before = pinchState();
        pointers.set(event.pointerId, point);
        const after = pinchState();
        const zoomed = zoomedView(pinchDistance ? after.distance / pinchDistance : 1, after.x, after.y);
        pinchDistance = after.distance;
        setView({ ...zoomed, panX: zoomed.panX + after.x - before.x, panY: zoomed.panY + after.y - before.y });
      }
    }

    function onPointerUp(event: PointerEvent) {
      if (!pointers.has(event.pointerId)) return;
      const wasClick = pointers.size === 1 && travel < CLICK_SLOP && event.type === 'pointerup';
      pointers.delete(event.pointerId);
      if (wasClick) {
        const point = local(event);
        const d = hitTest(point.x, point.y);
        if (d >= 0) onSelectRef.current(model.gameAt(d));
        else onClickBackgroundRef.current();
      }
    }

    function onWheel(event: WheelEvent) {
      event.preventDefault();
      takeControl();
      const point = local(event);
      const rate = event.deltaMode ? WHEEL_LINE_ZOOM_RATE : event.ctrlKey ? PINCH_ZOOM_RATE : WHEEL_ZOOM_RATE;
      const factor = Math.exp(-event.deltaY * rate);
      setView(zoomedView(factor, point.x, point.y));
    }

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerUp);
    const onPointerLeave = () => {
      pointer = null;
      setHovered(-1);
    };
    container.addEventListener('pointerleave', onPointerLeave);
    container.addEventListener('wheel', onWheel, { passive: false });

    // Keyboard: arrows pan, + zooms toward the mouse, − zooms out from the
    // centre. Works while the map has
    // focus or the mouse is over it, so clicking a game (which moves focus to
    // the info panel) does not switch the keys off. Typing in a field wins.
    const KEY_PANS: Record<string, [number, number]> = {
      ArrowLeft: [KEY_PAN_STEP, 0],
      ArrowRight: [-KEY_PAN_STEP, 0],
      ArrowUp: [0, KEY_PAN_STEP],
      ArrowDown: [0, -KEY_PAN_STEP],
    };
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="listbox"]')) return;
      if (document.activeElement !== container && pointer === null) return;
      const pan = KEY_PANS[event.key];
      if (pan) {
        // Arrow keys only belong to the map when it has focus; elsewhere they
        // scroll panels and move through lists.
        if (document.activeElement !== container) return;
        takeControl();
        setView({ ...view, panX: view.panX + pan[0], panY: view.panY + pan[1] });
      } else if (event.key === '+' || event.key === '=') {
        controllerRef.current?.zoomAtPointer(ZOOM_STEP);
      } else if (event.key === '-' || event.key === '_') {
        // Zooming out always keeps the centre still, wherever the mouse is.
        controllerRef.current?.zoomAround(1 / ZOOM_STEP, width / 2, height / 2, false);
      } else {
        return;
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', onKeyDown);

    // ---- Size
    function resize() {
      const nextWidth = container!.clientWidth;
      const nextHeight = container!.clientHeight;
      if (!nextWidth || !nextHeight) return;
      const resized = nextWidth !== width || nextHeight !== height;
      width = nextWidth;
      height = nextHeight;
      if (resized) skipTransition();
      dpr = window.devicePixelRatio || 1;
      for (const canvas of [dotCanvas!, labelCanvas!]) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      fitZoom = fitView().zoom;
      view = fitted ? clamp(view) : fitView();
      fitted = true;
      draw(); // resizing clears the canvases, so redraw now rather than next frame
    }
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();

    controllerRef.current = {
      zoomAround(factor, x, y, animate) {
        takeControl();
        const next = zoomedView(factor, x, y);
        if (animate) animateTo(next);
        else setView(next);
      },
      zoomAtPointer(factor) {
        takeControl();
        const { x, y } = pointer ?? { x: width / 2, y: height / 2 };
        setView(zoomedView(factor, x, y));
      },
      fit() {
        takeControl();
        animateTo(fitView());
      },
      focusGame(id, obscured) {
        const d = shownIndex(id);
        if (d < 0) return;
        const zoom = clampZoom(Math.max(view.zoom, fitZoom * FOCUS_ZOOM_FACTOR));
        const strip = visibleStrip(obscured);
        animateTo({
          zoom,
          panX: strip.left + strip.width / 2 - geometry.xs[d] * zoom,
          panY: height / 2 - geometry.ys[d] * zoom,
        }, GLIDE_MS, easeInOut);
      },
      setWeb(selectedId, similarGames, obscured) {
        if (selectedId !== trackedSelection) {
          trackedSelection = selectedId;
          movesAtSelection = userMoves;
        }
        const source = shownIndex(selectedId);
        const targets = source < 0
          ? []
          : (similarGames ?? []).map(({ id }) => id).filter((id) => shownIndex(id) >= 0);
        if (selectedId === null || targets.length === 0) {
          if (web && web.fadingSince === null) web.fadingSince = performance.now();
          return;
        }
        const shown = web && web.fadingSince === null && web.source === selectedId
          && web.targets.length === targets.length && web.targets.every((id, i) => id === targets[i]);
        if (shown) return;

        web = { source: selectedId, targets, startedAt: performance.now(), fadingSince: null };
        const cameraIsFree = userMoves === movesAtSelection && state.kind === 'rest';
        if (!cameraIsFree) return;
        // Frame a box centred on the selected game, wide enough to reach its
        // farthest similar game on each axis, so the game stays in the middle
        // of the visible map instead of wherever it falls in its web.
        const cx = geometry.xs[source], cy = geometry.ys[source];
        const ends = targets.map(shownIndex);
        const reachX = Math.max(...ends.map((d) => Math.abs(geometry.xs[d] - cx)));
        const reachY = Math.max(...ends.map((d) => Math.abs(geometry.ys[d] - cy)));
        animateTo(
          viewForBox(
            [cx - reachX, cy - reachY, cx + reachX, cy + reachY],
            { ...visibleStrip(obscured), height }, WEB_PADDING, clampZoom,
          ),
          GLIDE_MS,
          easeInOut,
        );
      },
      setGenre(next) {
        genre = next;
        applyGenre();
        render();
      },
      setScene(library, wanted) {
        const wasOnFullMap = state.kind === 'rest' && state.scene === 'full';
        const replaced = library !== shownLibrary;
        if (replaced) rebuild(library);
        const scene: MapScene = model.library ? wanted : 'full';
        const lostMovedDots = replaced && !wasOnFullMap;
        if (lostMovedDots) {
          showAtRest(scene);
          return;
        }
        if (replaced) render();
        const heading = state.kind === 'rest' ? state.scene : state.transition.to;
        if (scene !== heading) switchTo(scene);
      },
      setHighlight(on) {
        highlight = on;
        render();
      },
      skipTransition,
      render,
    };

    return () => {
      if (state.kind === 'switching') onTransitionChangeRef.current(false);
      observer.disconnect();
      cancelAnimationFrame(frame);
      stopAnimation();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerUp);
      container.removeEventListener('pointerleave', onPointerLeave);
      container.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      container.style.cursor = '';
      dots?.dispose();
      controllerRef.current = null;
    };
  }, [games]);

  // Selecting a game redraws the overlay at once. The view moves when the
  // game's similar games arrive.
  useEffect(() => {
    selectedIdRef.current = selectedId;
    const controller = controllerRef.current;
    controller?.setScene(library, scene);
    controller?.setWeb(selectedId, similarGames, { left: obscuredLeft, right: obscuredRight });
    controller?.render();
  }, [games, library, scene, selectedId, similarGames, obscuredLeft, obscuredRight]);

  useEffect(() => {
    controllerRef.current?.setGenre(selectedGenre);
  }, [games, selectedGenre]);

  useEffect(() => {
    controllerRef.current?.setHighlight(highlightLibrary);
  }, [games, highlightLibrary]);

  useEffect(() => {
    regionsRef.current = regions;
    controllerRef.current?.render();
  }, [regions]);

  // A canvas does not wait for web fonts, so redraw once the region font has loaded.
  useEffect(() => {
    let live = true;
    document.fonts.load(REGION_FONT).then(() => {
      if (live) controllerRef.current?.render();
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  // main.tsx switches the CSS variables before React re-renders, so they are current here.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    paletteRef.current = readPalette(container);
    controllerRef.current?.render();
  }, [themeMode]);

  useImperativeHandle(ref, () => {
    function centre() {
      const container = containerRef.current;
      return { x: (container?.clientWidth ?? 0) / 2, y: (container?.clientHeight ?? 0) / 2 };
    }
    return {
      zoomIn() {
        const { x, y } = centre();
        controllerRef.current?.zoomAround(ZOOM_STEP, x, y, true);
      },
      zoomOut() {
        const { x, y } = centre();
        controllerRef.current?.zoomAround(1 / ZOOM_STEP, x, y, true);
      },
      resetView() {
        controllerRef.current?.fit();
      },
      focusGame(id, obscured) {
        controllerRef.current?.focusGame(id, { left: obscured?.left ?? 0, right: obscured?.right ?? 0 });
      },
      skipTransition() {
        controllerRef.current?.skipTransition();
      },
      focus() {
        containerRef.current?.focus();
      },
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className="game-map-canvas"
      tabIndex={0}
      role="region"
      aria-label="Game map"
      aria-describedby="map-instructions"
    >
      <canvas ref={dotCanvasRef} aria-hidden="true" />
      <canvas ref={labelCanvasRef} aria-hidden="true" />
    </div>
  );
}
