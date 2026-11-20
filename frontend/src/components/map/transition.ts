import { easeInOut, glideView, type View, type Viewport } from './mapView';

export type MapScene = 'full' | 'library';

/** How far the dots are between the two scenes. */
export interface SceneBlend {
  /** 0 puts the library's games at their full-map positions, 1 at their own layout. */
  morph: number;
  /** 1 shows the games outside the library, 0 hides them. */
  othersAlpha: number;
}

export const REST: Record<MapScene, SceneBlend> = {
  full: { morph: 0, othersAlpha: 1 },
  library: { morph: 1, othersAlpha: 0 },
};

export type TransitionPhase = 'fade' | 'move';

export const PHASE_MS: Record<TransitionPhase, number> = { fade: 1000, move: 1400 };

const PHASE_ORDER: Record<MapScene, readonly [TransitionPhase, TransitionPhase]> = {
  library: ['fade', 'move'],
  full: ['move', 'fade'],
};

export interface SceneTransition {
  to: MapScene;
  /** The camera when the switch starts. */
  start: View;
  /** The camera between the two phases: the library's games framed where they sit on the full map. */
  between: View;
  /** The camera at the end: the scene it switches to, fitted. */
  end: View;
  viewport: Viewport;
}

export type SceneState =
  | { kind: 'rest'; scene: MapScene }
  | { kind: 'switching'; transition: SceneTransition };

export interface TransitionSample {
  phase: TransitionPhase | 'done';
  blend: SceneBlend;
  view: View;
}

/**
 * The morph and camera that put every library game `t` of the way along the
 * straight screen line from its place in `fullView` to its place in `libraryView`.
 */
function blendScreenPositions(fullView: View, libraryView: View, t: number): { morph: number; view: View } {
  const fullWeight = (1 - t) * fullView.zoom;
  const libraryWeight = t * libraryView.zoom;
  const zoom = fullWeight + libraryWeight;
  return {
    morph: libraryWeight / zoom,
    view: {
      zoom,
      panX: (1 - t) * fullView.panX + t * libraryView.panX,
      panY: (1 - t) * fullView.panY + t * libraryView.panY,
    },
  };
}

/** What the map shows `elapsed` ms into a switch. From the end on, it is the target scene at rest. */
export function sampleTransition(transition: SceneTransition, elapsed: number): TransitionSample {
  const { to, start, between, end, viewport } = transition;
  const [first, second] = PHASE_ORDER[to];
  if (elapsed >= PHASE_MS[first] + PHASE_MS[second]) return { phase: 'done', blend: REST[to], view: end };

  const inFirst = elapsed < PHASE_MS[first];
  const phase = inFirst ? first : second;
  const [from, target] = inFirst ? [start, between] : [between, end];
  const linear = inFirst ? elapsed / PHASE_MS[first] : (elapsed - PHASE_MS[first]) / PHASE_MS[second];
  const t = easeInOut(Math.max(0, linear));
  const towardsLibrary = to === 'library' ? t : 1 - t;

  if (phase === 'fade') {
    return {
      phase,
      blend: { morph: 0, othersAlpha: 1 - towardsLibrary },
      view: glideView(from, target, t, viewport),
    };
  }
  const [fullView, libraryView] = to === 'library' ? [from, target] : [target, from];
  const { morph, view } = blendScreenPositions(fullView, libraryView, towardsLibrary);
  return { phase, blend: { morph, othersAlpha: 0 }, view };
}
