// Canvas colours come from the --map-* CSS variables in app.css, so they
// follow light and dark mode.
export interface MapPalette {
  text: string;
  muted: string;
  halo: string;
  selected: string;
  selectedUnderlay: string;
  tipBackground: string;
  tipBorder: string;
}

export function readPalette(element: Element): MapPalette {
  const style = getComputedStyle(element);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    text: read('--map-text', '#1f2937'),
    muted: read('--map-muted', '#4b5563'),
    halo: read('--map-halo', '#f7f7f5'),
    selected: read('--map-selected', '#111827'),
    selectedUnderlay: read('--map-selected-underlay', 'rgb(29 78 216 / 16%)'),
    tipBackground: read('--map-tip-bg', '#ffffff'),
    tipBorder: read('--map-tip-border', '#d4d4cf'),
  };
}

export type Rgb = [red: number, green: number, blue: number];

/** A #rrggbb colour as three values from 0 to 1. */
export function hexToRgb(hex: string): Rgb {
  const value = parseInt(hex.slice(1), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}
