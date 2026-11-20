export interface View {
  zoom: number;
  panX: number;
  panY: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export type Box = [left: number, top: number, right: number, bottom: number];

/**
 * The smallest box viewForBox fits, in map units. The layout fills about 2000
 * units and keeps games at least 1 apart, so a library of one game would
 * otherwise zoom in without limit.
 */
const MIN_BOX_SIZE = 50;

export const easeOut = (t: number) => 1 - (1 - t) ** 3;
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * The view that fits a box of map coordinates into `area`, which starts at
 * the map's top-left corner. `limitZoom` runs before the pan is worked out, so
 * a limited zoom still centres the box.
 */
export function viewForBox(
  [left, top, right, bottom]: Box,
  area: Viewport,
  padding: number,
  limitZoom = (zoom: number) => zoom,
): View {
  const zoom = limitZoom(Math.max(
    Math.min(
      (area.width - 2 * padding) / Math.max(right - left, MIN_BOX_SIZE),
      (area.height - 2 * padding) / Math.max(bottom - top, MIN_BOX_SIZE),
    ),
    1e-6,
  ));
  return {
    zoom,
    panX: area.width / 2 - ((left + right) / 2) * zoom,
    panY: area.height / 2 - ((top + bottom) / 2) * zoom,
  };
}

/**
 * The view `t` (0 to 1) of the way from one view to another. The zoom changes
 * by an equal ratio each step and the map point at the screen centre travels
 * in a straight line, so a large zoom change reads as one steady move.
 */
export function glideView(from: View, to: View, t: number, { width, height }: Viewport): View {
  const centreX = (v: View) => (width / 2 - v.panX) / v.zoom;
  const centreY = (v: View) => (height / 2 - v.panY) / v.zoom;
  const zoom = from.zoom * (to.zoom / from.zoom) ** t;
  return {
    zoom,
    panX: width / 2 - (centreX(from) + (centreX(to) - centreX(from)) * t) * zoom,
    panY: height / 2 - (centreY(from) + (centreY(to) - centreY(from)) * t) * zoom,
  };
}
